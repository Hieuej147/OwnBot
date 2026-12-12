type ScheduleFrame = (flush: () => void) => () => void;

export function createFramedStore<T>(read: () => T, listen: (notify: () => void) => () => void, schedule: ScheduleFrame) {
  let snapshot = read();
  return {
    getSnapshot: () => snapshot,
    subscribe(notify: () => void) {
      let cancel: (() => void) | undefined;
      const publish = () => {
        cancel = undefined;
        const next = read();
        if (!Object.is(snapshot, next)) {
          snapshot = next;
          notify();
        }
      };
      const unsubscribe = listen(() => { cancel ??= schedule(publish); });
      publish();
      return () => {
        cancel?.();
        unsubscribe();
      };
    },
  };
}
