//! Shows one banner through the D-Bus notification server and reports its click.
//!
//! notify-rust opens a new message stream after each message. A signal that
//! arrives between two streams is lost, and the thread then waits forever.
//! GNOME sends `ActivationToken` right before `ActionInvoked`, so the lost
//! signal can be the click. This module reads all signals of a banner from one
//! stream, which it opens before it sends the banner.

use super::notify::WaiterSlots;
use futures_util::StreamExt;
use std::collections::HashMap;
use zbus::{message::Type, Connection, MatchRule, MessageStream, Variant};

const SERVICE: &str = "org.freedesktop.Notifications";
const PATH: &str = "/org/freedesktop/Notifications";
const DEFAULT_ACTION: &str = "default";

/// Shows a banner and waits until the user clicks or clears it. Returns true
/// after a click. Without a free slot, it shows the banner and does not wait.
pub(crate) async fn show(
    connection: &Connection,
    slots: &WaiterSlots,
    title: &str,
    body: &str,
) -> zbus::Result<bool> {
    let Some(_slot) = slots.try_acquire() else {
        send(connection, title, body).await?;
        return Ok(false);
    };
    let rule = MatchRule::builder()
        .msg_type(Type::Signal)
        .interface(SERVICE)
        .path(PATH)
        .build()?;
    let signals = MessageStream::for_match_rule(rule, connection, None).await?;
    let id = send(connection, title, body).await?;
    Ok(was_clicked(signals, id).await)
}

async fn send(connection: &Connection, title: &str, body: &str) -> zbus::Result<u32> {
    let program = std::env::current_exe()
        .ok()
        .and_then(|path| Some(path.file_name()?.to_str()?.to_string()))
        .unwrap_or_else(|| "halv".to_string());
    let replaced_id = 0_u32;
    let icon = "";
    let actions = vec![DEFAULT_ACTION, DEFAULT_ACTION];
    let hints: HashMap<&str, Variant<'_>> = HashMap::new();
    let server_timeout = -1_i32;
    connection
        .call_method(
            Some(SERVICE),
            PATH,
            Some(SERVICE),
            "Notify",
            &(
                program.as_str(),
                replaced_id,
                icon,
                title,
                body,
                actions,
                hints,
                server_timeout,
            ),
        )
        .await?
        .body()
        .deserialize()
}

/// Reads the signals until one ends the banner `id`. Each app on the bus gets
/// the signals of all banners, so the id decides.
async fn was_clicked(mut signals: MessageStream, id: u32) -> bool {
    while let Some(Ok(signal)) = signals.next().await {
        let header = signal.header();
        let body = signal.body();
        match header.member().map(|member| member.as_str()) {
            Some("ActionInvoked") => match body.deserialize::<(u32, String)>() {
                Ok((banner, action)) if banner == id => return action == DEFAULT_ACTION,
                _ => {}
            },
            Some("NotificationClosed") => match body.deserialize::<(u32, u32)>() {
                Ok((banner, _reason)) if banner == id => return false,
                _ => {}
            },
            _ => {}
        }
    }
    false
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

    #[derive(Clone, Copy)]
    enum Signal {
        Token(u32),
        Click(u32),
        Close(u32),
    }

    /// A notification server that answers one `Notify` call with `id` and then
    /// sends `signals` without a pause.
    async fn serve(server: Connection, id: u32, signals: Vec<Signal>) -> Connection {
        let mut calls = MessageStream::from(&server);
        loop {
            let call = calls.next().await.unwrap().unwrap();
            let header = call.header();
            if header.member().map(|member| member.as_str()) == Some("Notify") {
                server.reply(&header, &id).await.unwrap();
                break;
            }
        }
        for signal in signals {
            let to = None::<&str>;
            match signal {
                Signal::Token(id) => {
                    server
                        .emit_signal(to, PATH, SERVICE, "ActivationToken", &(id, "token"))
                        .await
                }
                Signal::Click(id) => {
                    server
                        .emit_signal(to, PATH, SERVICE, "ActionInvoked", &(id, DEFAULT_ACTION))
                        .await
                }
                Signal::Close(id) => {
                    server
                        .emit_signal(to, PATH, SERVICE, "NotificationClosed", &(id, 2_u32))
                        .await
                }
            }
            .unwrap();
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
        let (client, server) = connect().await;
        let (clicked, _server) = futures_util::join!(
            show(&client, slots, "Halv", "finished"),
            serve(server, id, signals),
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
            let serve_and_leave = async { drop(serve(server, 7, Vec::new()).await) };
            let (clicked, ()) =
                futures_util::join!(show(&client, &slots, "Halv", ""), serve_and_leave);
            assert!(!clicked.unwrap());
            let free = slots.try_acquire().is_some();
            free
        });
        assert!(free);
    }
}
