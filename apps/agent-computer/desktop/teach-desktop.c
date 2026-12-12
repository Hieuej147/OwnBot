// Emit a bounded vocabulary of desktop events. Window titles, keys, clipboard data and
// pointer coordinates inside application windows never cross the broker pipe.
#include <X11/Xatom.h>
#include <X11/Xlib.h>
#include <X11/Xproto.h>
#include <X11/Xutil.h>
#include <X11/extensions/record.h>
#include <poll.h>
#include <stdio.h>
#include <strings.h>

typedef struct {
  Display *display;
  Window root;
  Atom active_property;
  Window active;
  unsigned int held;
  int recording;
} Observer;

static int ignore_disappeared_window(Display *display, XErrorEvent *event) {
  (void)display;
  (void)event;
  return 0;
}

static int is_browser_class(const char *name) {
  return name && (!strcasecmp(name, "chromium") || !strcasecmp(name, "chromium-browser") ||
      !strcasecmp(name, "google-chrome") || !strcasecmp(name, "brave-browser"));
}

static void focus(Observer *observer) {
  Atom type;
  int format;
  unsigned long count, remaining;
  unsigned char *bytes = NULL;
  if (XGetWindowProperty(observer->display, observer->root, observer->active_property, 0, 1,
      False, XA_WINDOW, &type, &format, &count, &remaining, &bytes) != Success) return;
  Window active = type == XA_WINDOW && format == 32 && count == 1 ? *(Window *)bytes : None;
  if (bytes) XFree(bytes);
  if (observer->active == active) return;
  observer->active = active;
  XClassHint hint = {0};
  int browser = active != None && XGetClassHint(observer->display, active, &hint) &&
      (is_browser_class(hint.res_name) || is_browser_class(hint.res_class));
  if (hint.res_name) XFree(hint.res_name);
  if (hint.res_class) XFree(hint.res_class);
  puts(browser ? "focus browser" : "focus desktop");
}

static void pointer(Observer *observer, const xEvent *event) {
  unsigned int button = event->u.u.detail;
  int press = event->u.u.type == ButtonPress;
  if (button < 1 || button > 3 || (!press && observer->held != button)) return;
  observer->held = 0;
  // Verify the pointer is on the root itself. A race with motion or an app window fails closed.
  Window root, child;
  int x, y, child_x, child_y;
  unsigned int modifiers;
  if (!XQueryPointer(observer->display, observer->root, &root, &child, &x, &y,
      &child_x, &child_y, &modifiers) || child != None || x != event->u.keyButtonPointer.rootX ||
      y != event->u.keyButtonPointer.rootY || x < 0 || x >= 1280 || y < 0 || y >= 800) return;
  static const char *buttons[] = {"left", "middle", "right"};
  printf("pointer %s %s %d %d\n", press ? "down" : "up", buttons[button - 1], x, y);
  if (press) observer->held = button;
}

static void record(XPointer context, XRecordInterceptData *data) {
  Observer *observer = (Observer *)context;
  if (data->category == XRecordStartOfData) {
    observer->recording = 1;
    focus(observer);
  } else if (data->category == XRecordFromServer && !data->client_swapped) {
    for (unsigned long offset = 0; offset + sizeof(xEvent) <= 4 * data->data_len; offset += sizeof(xEvent)) {
      const xEvent *event = (const xEvent *)(data->data + offset);
      if (event->u.u.type == ButtonPress || event->u.u.type == ButtonRelease) pointer(observer, event);
    }
  }
  XRecordFreeData(data);
}

int main(void) {
  setvbuf(stdout, NULL, _IOLBF, 0);
  Display *display = XOpenDisplay(NULL);
  if (!display) return 1;
  XSetErrorHandler(ignore_disappeared_window);
  Observer observer = {
    .display = display, .root = DefaultRootWindow(display), .active_property = XInternAtom(display, "_NET_ACTIVE_WINDOW", False),
    .active = (Window)-1,
  };
  XSelectInput(display, observer.root, PropertyChangeMask);

  Display *events = XOpenDisplay(NULL);
  int major, minor;
  if (!events || !XRecordQueryVersion(display, &major, &minor)) return 1;
  XRecordRange *range = XRecordAllocRange();
  if (!range) return 1;
  range->device_events.first = ButtonPress;
  range->device_events.last = ButtonRelease;
  XRecordClientSpec clients = XRecordAllClients;
  XRecordContext context = XRecordCreateContext(display, 0, &clients, 1, &range, 1);
  XFree(range);
  XSync(display, False);
  if (!context || !XRecordEnableContextAsync(events, context, record, (XPointer)&observer)) return 1;
  XFlush(events);
  struct pollfd fds[] = {{ConnectionNumber(display), POLLIN, 0}, {ConnectionNumber(events), POLLIN, 0}};
  for (;;) {
    while (XPending(display)) {
      XEvent event;
      XNextEvent(display, &event);
      if (observer.recording && event.type == PropertyNotify && event.xproperty.atom == observer.active_property) focus(&observer);
    }
    if (poll(fds, 2, -1) < 0 || (fds[0].revents & ~POLLIN) || (fds[1].revents & ~POLLIN)) return 1;
    if (fds[1].revents & POLLIN) XRecordProcessReplies(events);
  }
}
