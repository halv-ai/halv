"""A notification server with the signal order of GNOME Shell: ActivationToken,
ActionInvoked and NotificationClosed leave with no pause between them."""
import dbus, dbus.service
from dbus.mainloop.glib import DBusGMainLoop
from gi.repository import GLib

I = "org.freedesktop.Notifications"


class Server(dbus.service.Object):
    last = 0

    @dbus.service.method(I, in_signature="susssasa{sv}i", out_signature="u")
    def Notify(self, app, replaces, icon, title, body, actions, hints, timeout):
        self.last += 1
        return self.last

    @dbus.service.method(I, out_signature="as")
    def GetCapabilities(self): return ["actions", "body", "persistence"]

    @dbus.service.method(I, out_signature="ssss")
    def GetServerInformation(self): return ("qa-gnome-order", "qa", "1", "1.2")

    @dbus.service.method(I, in_signature="u")
    def CloseNotification(self, i): self.NotificationClosed(i, 3)

    @dbus.service.signal(I, signature="us")
    def ActivationToken(self, i, token): pass

    @dbus.service.signal(I, signature="us")
    def ActionInvoked(self, i, action): pass

    @dbus.service.signal(I, signature="uu")
    def NotificationClosed(self, i, reason): pass

    # `steps` is a list such as "clear:3 click:4". All signals leave in one burst.
    @dbus.service.method("qa.Control", in_signature="s")
    def Act(self, steps):
        for step in steps.split():
            what, i = step.split(":"); i = dbus.UInt32(int(i))
            if what == "click":
                self.ActivationToken(i, "qa-token-%d" % i); self.ActionInvoked(i, "default")
            self.NotificationClosed(i, dbus.UInt32(2))


DBusGMainLoop(set_as_default=True)
name = dbus.service.BusName(I, dbus.SessionBus())
Server(name, "/org/freedesktop/Notifications")
GLib.MainLoop().run()
