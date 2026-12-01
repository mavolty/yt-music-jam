// Queue drag-and-drop state machine.
//
// Loaded as a classic script in the isolated world between machine.js and
// content.js (never in the main world). One pointer at a time:
//   idle --press--> pressed --far--> dragging --over--> dragging
//   pressed --release|cancel--> idle (a click, or nothing)
//   dragging --drop|cancel--> idle
(() => {
  const machine = globalThis.ytmJamMachine;

  const DRAG_START_PX = 4;
  const TABLE = {
    idle: { press: 'pressed' },
    pressed: { far: 'dragging', release: 'idle', cancel: 'idle' },
    dragging: { over: 'dragging', drop: 'idle', cancel: 'idle' }
  };

  function createQueueDrag({ canMove, startPx = DRAG_START_PX, onDragStart, onOver, onMove, onEnd } = {}) {
    const state = machine('queue-drag', 'idle', TABLE);

    function press({ id, pointerId, startY, isPrimary = true, button = 0, onButton = false, capture, extra } = {}) {
      if (!state.is('idle') || !isPrimary || button !== 0 || onButton || !canMove?.()) return false;
      if (capture && !capture()) return false;
      state.go('press', { id, pointerId, startY, extra });
      return true;
    }

    function move({ pointerId, clientY, findBefore } = {}) {
      const d = state.data;
      if (state.is('idle') || pointerId !== d.pointerId) return false;
      const dy = clientY - d.startY;
      if (state.is('pressed')) {
        if (Math.abs(dy) < startPx) return false;
        state.go('far', { ...d, before: undefined });
        onDragStart?.(state.data);
      }
      const before = findBefore ? findBefore(clientY, state.data) : null;
      state.go('over', { ...state.data, before });
      onOver?.(state.data, dy, before);
      return true;
    }

    function end({ pointerId, cancelled = false } = {}) {
      const d = state.data;
      if (state.is('idle') || pointerId !== d.pointerId) return null;
      const wasDragging = state.is('dragging');
      state.go(cancelled ? 'cancel' : wasDragging ? 'drop' : 'release');
      const committed = wasDragging && !cancelled && d.before !== undefined && Boolean(canMove?.());
      if (committed) onMove?.(d.id, d.before);
      onEnd?.(d, { wasDragging, cancelled, committed });
      return { wasDragging, cancelled, committed };
    }

    return {
      press,
      move,
      end,
      is: (...states) => state.is(...states),
      get state() { return state.state; },
      get data() { return state.data; }
    };
  }

  createQueueDrag.DRAG_START_PX = DRAG_START_PX;
  createQueueDrag.TABLE = TABLE;
  globalThis.ytmJamQueueDrag = createQueueDrag;
})();
