//! Shows one banner through the D-Bus notification server and reports its click.
//!
//! notify-rust opens a new message stream after each message. A signal that
//! arrives between two streams is lost, and the thread then waits forever.
//! GNOME sends `ActivationToken` right before `ActionInvoked`, so the lost
//! signal can be the click. This module reads all messages of a banner from
//! one stream, which it opens before it sends the banner.
//!
//! The reply to `Notify` comes from the same stream. A stream that nobody reads
//! holds 64 messages, and then the connection stops before it gets the reply.

use super::notify::WaiterSlots;
use futures_util::StreamExt;
use std::collections::HashMap;
use zbus::{
    message::Type, names::OwnedUniqueName, Connection, MatchRule, Message, MessageStream, Variant,
};

const SERVICE: &str = "org.freedesktop.Notifications";
const PATH: &str = "/org/freedesktop/Notifications";
const BUS: &str = "org.freedesktop.DBus";
const BUS_PATH: &str = "/org/freedesktop/DBus";
const DEFAULT_ACTION: &str = "default";

/// Shows a banner and waits until the user clicks or clears it, or until its
/// server stops. Returns true after a click. Without a free slot, it shows the
/// banner and does not wait.
pub(crate) async fn show(
    connection: &Connection,
    slots: &WaiterSlots,
    title: &str,
    body: &str,
) -> zbus::Result<bool> {
    let slot = slots.try_acquire();
    if slot.is_some() {
        subscribe(connection).await?;
    }
    let mut messages = MessageStream::from(connection);
    let call = notify_call(title, body)?;
    let serial = call.primary_header().serial_num();
    connection.send(&call).await?;

    let mut early_ends = Vec::new();
    let banner = loop {
        let message = messages.next().await.ok_or(zbus::Error::InvalidReply)??;
        if message.header().reply_serial() == Some(serial) {
            break Banner::from_reply(message)?;
        }
        early_ends.extend(End::read(&message));
    };
    if slot.is_none() {
        return Ok(false);
    }
    if let Some(clicked) = early_ends.iter().find_map(|end| banner.clicked(end)) {
        return Ok(clicked);
    }
    while let Some(Ok(message)) = messages.next().await {
        if let Some(clicked) = End::read(&message).and_then(|end| banner.clicked(&end)) {
            return Ok(clicked);
        }
    }
    Ok(false)
}

/// Asks the bus for the signals of all banners and for the changes of the
/// notification server. The rules end with the connection.
async fn subscribe(connection: &Connection) -> zbus::Result<()> {
    let banner_signals = MatchRule::builder()
        .msg_type(Type::Signal)
        .interface(SERVICE)
        .path(PATH)
        .build()?;
    let server_changes = MatchRule::builder()
        .msg_type(Type::Signal)
        .sender(BUS)
        .path(BUS_PATH)
        .interface(BUS)
        .member("NameOwnerChanged")
        .add_arg(SERVICE)
        .build()?;
    for rule in [banner_signals, server_changes] {
        connection
            .call_method(Some(BUS), BUS_PATH, Some(BUS), "AddMatch", &rule)
            .await?;
    }
    Ok(())
}

fn notify_call(title: &str, body: &str) -> zbus::Result<Message> {
    let program = std::env::current_exe()
        .ok()
        .and_then(|path| Some(path.file_name()?.to_str()?.to_string()))
        .unwrap_or_else(|| "halv".to_string());
    let replaced_id = 0_u32;
    let icon = "";
    let actions = vec![DEFAULT_ACTION, DEFAULT_ACTION];
    let hints: HashMap<&str, Variant<'_>> = HashMap::new();
    let server_timeout = -1_i32;
    Message::method_call(PATH, "Notify")
        .destination(SERVICE)
        .interface(SERVICE)
        .build(&(
            program.as_str(),
            replaced_id,
            icon,
            title,
            body,
            actions,
            hints,
            server_timeout,
        ))
}

/// A banner on the screen.
struct Banner {
    id: u32,
    /// The connection of the server that shows the banner.
    server: Option<OwnedUniqueName>,
}

/// A signal that can end a banner.
enum End {
    Action(u32, String),
    Closed(u32),
    ServerLeft(String),
}

impl Banner {
    fn from_reply(reply: Message) -> zbus::Result<Self> {
        if reply.message_type() == Type::Error {
            return Err(reply.into());
        }
        Ok(Self {
            id: reply.body().deserialize()?,
            server: reply.header().sender().map(|name| name.to_owned().into()),
        })
    }

    /// Tells if `end` is a click on this banner. Returns `None` when `end` does
    /// not end this banner. Each app on the bus gets the signals of all
    /// banners, so the id decides.
    fn clicked(&self, end: &End) -> Option<bool> {
        match end {
            End::Action(id, action) => (*id == self.id).then(|| action == DEFAULT_ACTION),
            End::Closed(id) => (*id == self.id).then_some(false),
            // A call to a stopped server starts it, and that also changes the
            // owner. Only the server that answered can end the banner.
            End::ServerLeft(name) => {
                let server = self.server.as_ref()?;
                (server.as_str() == name).then_some(false)
            }
        }
    }
}

impl End {
    fn read(message: &Message) -> Option<Self> {
        if message.message_type() != Type::Signal {
            return None;
        }
        let header = message.header();
        let body = message.body();
        match (header.interface()?.as_str(), header.member()?.as_str()) {
            (SERVICE, "ActionInvoked") => {
                let (id, action) = body.deserialize().ok()?;
                Some(Self::Action(id, action))
            }
            (SERVICE, "NotificationClosed") => {
                let (id, _reason) = body.deserialize::<(u32, u32)>().ok()?;
                Some(Self::Closed(id))
            }
            (BUS, "NameOwnerChanged") if header.sender()?.as_str() == BUS => {
                let (name, old, _new) = body.deserialize::<(String, String, String)>().ok()?;
                (name == SERVICE).then_some(Self::ServerLeft(old))
            }
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::future::join_all;
    use std::os::unix::net::UnixStream;
    use std::time::Duration;
    use zbus::{connection::Builder, Guid};

    const ROUNDS: usize = 20;
    const BANNERS: u32 = 16;

    /// The bus name of the test server.
    const SERVER: &str = ":1.7";

    #[derive(Clone, Copy)]
    enum Signal {
        Token(u32),
        Click(u32),
        Close(u32),
        /// The owner of the notification service changes.
        Owner {
            old: &'static str,
            new: &'static str,
        },
    }

    impl Signal {
        fn message(self) -> Message {
            let banner = |member| Message::signal(PATH, SERVICE, member).sender(SERVER);
            match self {
                Signal::Token(id) => banner("ActivationToken").build(&(id, "token")),
                Signal::Click(id) => banner("ActionInvoked").build(&(id, DEFAULT_ACTION)),
                Signal::Close(id) => banner("NotificationClosed").build(&(id, 2_u32)),
                Signal::Owner { old, new } => Message::signal(BUS_PATH, BUS, "NameOwnerChanged")
                    .sender(BUS)
                    .build(&(SERVICE, old, new)),
            }
            .unwrap()
        }
    }

    /// Plays the bus and the notification server. It answers one `Notify` call
    /// with `id`, and sends the signals before and after that answer without a
    /// pause. Like a bus, it sends only the signals that the client asked for.
    async fn serve(
        server: Connection,
        id: u32,
        before: Vec<Signal>,
        after: Vec<Signal>,
    ) -> Connection {
        let mut calls = MessageStream::from(&server);
        let mut rules = Vec::new();
        let notify = loop {
            let call = calls.next().await.unwrap().unwrap();
            match call.header().member().map(|member| member.as_str()) {
                Some("AddMatch") => {
                    rules.push(call.body().deserialize::<String>().unwrap());
                    server.reply(&call.header(), &()).await.unwrap();
                }
                Some("Notify") => break call,
                _ => {}
            }
        };
        let asked_for = |signal: &Message| {
            rules.iter().any(|rule| {
                let rule = MatchRule::try_from(rule.as_str()).unwrap();
                rule.matches(signal).unwrap()
            })
        };
        let answer = Message::method_return(&notify.header())
            .sender(SERVER)
            .build(&id)
            .unwrap();
        let before = before.into_iter().map(Signal::message).filter(&asked_for);
        let after = after.into_iter().map(Signal::message).filter(&asked_for);
        for message in before.chain([answer]).chain(after) {
            server.send(&message).await.unwrap();
        }
        server
    }

    async fn connect() -> (Connection, Connection) {
        let (client, server) = UnixStream::pair().unwrap();
        let (client, server) = futures_util::join!(
            Builder::unix_stream(client).p2p().build(),
            Builder::unix_stream(server)
                .server(Guid::generate())
                .p2p()
                .build(),
        );
        (client.unwrap(), server.unwrap())
    }

    /// Shows one banner against a server that sends `signals`. The server
    /// stays connected, so only a signal can end the wait.
    async fn banner(slots: &WaiterSlots, id: u32, signals: Vec<Signal>) -> bool {
        banner_with_early_signals(slots, id, Vec::new(), signals).await
    }

    /// Like `banner`, with signals before the server answers the call.
    async fn banner_with_early_signals(
        slots: &WaiterSlots,
        id: u32,
        before: Vec<Signal>,
        after: Vec<Signal>,
    ) -> bool {
        let (client, server) = connect().await;
        let (clicked, _server) = futures_util::join!(
            show(&client, slots, "Halv", "finished"),
            serve(server, id, before, after),
        );
        clicked.unwrap()
    }

    /// Runs `test` on its own thread, because a lost signal never ends the wait.
    fn within_deadline<T: Send + 'static>(
        test: impl std::future::Future<Output = T> + Send + 'static,
    ) -> T {
        let (done, result) = std::sync::mpsc::channel();
        std::thread::spawn(move || done.send(zbus::block_on(test)));
        result
            .recv_timeout(Duration::from_secs(30))
            .expect("a banner still waits: a signal was lost")
    }

    #[test]
    fn a_click_right_behind_its_activation_token_is_reported() {
        let clicks = within_deadline(async {
            let slots = WaiterSlots::new(1);
            let mut clicks = 0;
            for _ in 0..ROUNDS {
                let signals = vec![Signal::Token(7), Signal::Click(7), Signal::Close(7)];
                clicks += usize::from(banner(&slots, 7, signals).await);
            }
            clicks
        });
        assert_eq!(clicks, ROUNDS);
    }

    #[test]
    fn closed_banners_free_their_slots_when_many_signals_arrive_at_once() {
        let (clicks, free) = within_deadline(async {
            let slots = WaiterSlots::new(BANNERS as usize);
            let burst: Vec<Signal> = (1..=BANNERS)
                .flat_map(|id| [Signal::Token(id), Signal::Close(id)])
                .collect();
            let shown = (1..=BANNERS).map(|id| banner(&slots, id, burst.clone()));
            let clicks = join_all(shown).await;
            let free = std::iter::from_fn(|| slots.try_acquire()).collect::<Vec<_>>();
            (clicks, free.len())
        });
        assert_eq!(clicks, vec![false; BANNERS as usize]);
        assert_eq!(free, BANNERS as usize);
    }

    #[test]
    fn a_click_on_another_banner_is_not_reported() {
        let clicked = within_deadline(async {
            let slots = WaiterSlots::new(1);
            banner(&slots, 7, vec![Signal::Click(8), Signal::Close(7)]).await
        });
        assert!(!clicked);
    }

    #[test]
    fn a_click_is_reported_after_another_banner_closes() {
        let clicked = within_deadline(async {
            let slots = WaiterSlots::new(1);
            banner(&slots, 7, vec![Signal::Close(8), Signal::Click(7)]).await
        });
        assert!(clicked);
    }

    #[test]
    fn a_click_is_reported_after_more_early_signals_than_a_stream_holds() {
        let (clicked, free) = within_deadline(async {
            let slots = WaiterSlots::new(1);
            let before = (100..300).map(Signal::Close).collect();
            let after = vec![Signal::Click(7)];
            let clicked = banner_with_early_signals(&slots, 7, before, after).await;
            let free = slots.try_acquire().is_some();
            (clicked, free)
        });
        assert!(clicked);
        assert!(free);
    }

    #[test]
    fn a_click_before_the_answer_of_the_server_is_reported() {
        let clicked = within_deadline(async {
            let slots = WaiterSlots::new(1);
            banner_with_early_signals(&slots, 7, vec![Signal::Click(7)], Vec::new()).await
        });
        assert!(clicked);
    }

    #[test]
    fn a_server_that_leaves_the_bus_frees_the_slot() {
        let (clicked, free) = within_deadline(async {
            let slots = WaiterSlots::new(1);
            let left = Signal::Owner {
                old: SERVER,
                new: "",
            };
            let clicked = banner(&slots, 7, vec![left]).await;
            let free = slots.try_acquire().is_some();
            (clicked, free)
        });
        assert!(!clicked);
        assert!(free);
    }

    #[test]
    fn a_click_right_before_the_server_leaves_is_reported() {
        let clicked = within_deadline(async {
            let slots = WaiterSlots::new(1);
            let left = Signal::Owner {
                old: SERVER,
                new: "",
            };
            banner(&slots, 7, vec![Signal::Click(7), left]).await
        });
        assert!(clicked);
    }

    #[test]
    fn a_server_that_starts_for_the_banner_does_not_end_the_wait() {
        let clicked = within_deadline(async {
            let slots = WaiterSlots::new(1);
            let before = vec![
                Signal::Owner {
                    old: ":1.3",
                    new: "",
                },
                Signal::Owner {
                    old: "",
                    new: SERVER,
                },
            ];
            banner_with_early_signals(&slots, 7, before, vec![Signal::Click(7)]).await
        });
        assert!(clicked);
    }

    #[test]
    fn a_banner_above_the_cap_shows_without_a_wait() {
        let clicked = within_deadline(async {
            let slots = WaiterSlots::new(0);
            banner(&slots, 7, Vec::new()).await
        });
        assert!(!clicked);
    }

    #[test]
    fn a_lost_connection_ends_the_wait_and_frees_the_slot() {
        let free = within_deadline(async {
            let slots = WaiterSlots::new(1);
            let (client, server) = connect().await;
            let serve_and_leave = async { drop(serve(server, 7, Vec::new(), Vec::new()).await) };
            let (clicked, ()) =
                futures_util::join!(show(&client, &slots, "Halv", ""), serve_and_leave);
            assert!(!clicked.unwrap());
            let free = slots.try_acquire().is_some();
            free
        });
        assert!(free);
    }
}
