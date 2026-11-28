#!/usr/bin/env python3
# Usage: xtype.py "key:ctrl+l" "sleep:0.5" "/some/path" "key:Return" "click:X,Y"
# Send keystrokes to whatever X window has focus, via XTest (ctypes, no deps).
import ctypes, sys, time
x = ctypes.cdll.LoadLibrary('libX11.so.6'); t = ctypes.cdll.LoadLibrary('libXtst.so.6')
x.XOpenDisplay.restype = ctypes.c_void_p
d = x.XOpenDisplay(None)
x.XStringToKeysym.restype = ctypes.c_ulong
x.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
t.XTestFakeKeyEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
x.XFlush.argtypes = [ctypes.c_void_p]
NAMES = {'/': 'slash', '.': 'period', '-': 'minus', '_': 'underscore', ' ': 'space', ':': 'colon'}
SHIFTED = set('_:') | set('ABCDEFGHIJKLMNOPQRSTUVWXYZ')
def key(name, shift=False, ctrl=False):
    mods = []
    if ctrl: mods.append(x.XKeysymToKeycode(d, x.XStringToKeysym(b'Control_L')))
    if shift: mods.append(x.XKeysymToKeycode(d, x.XStringToKeysym(b'Shift_L')))
    code = x.XKeysymToKeycode(d, x.XStringToKeysym(name.encode()))
    for m in mods: t.XTestFakeKeyEvent(d, m, 1, 0)
    t.XTestFakeKeyEvent(d, code, 1, 0); t.XTestFakeKeyEvent(d, code, 0, 0)
    for m in reversed(mods): t.XTestFakeKeyEvent(d, m, 0, 0)
    x.XFlush(d); time.sleep(0.03)
for arg in sys.argv[1:]:
    if arg.startswith('key:'):
        parts = arg[4:].split('+'); key(parts[-1], 'shift' in parts, 'ctrl' in parts)
    elif arg.startswith('click:'):
        cx, cy = map(int, arg[6:].split(','))
        t.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]
        t.XTestFakeButtonEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
        t.XTestFakeMotionEvent(d, -1, cx, cy, 0); x.XFlush(d); time.sleep(0.2)
        t.XTestFakeButtonEvent(d, 1, 1, 0); t.XTestFakeButtonEvent(d, 1, 0, 0); x.XFlush(d); time.sleep(0.3)
    elif arg.startswith('sleep:'):
        time.sleep(float(arg[6:]))
    else:
        for ch in arg: key(NAMES.get(ch, ch.lower() if ch in SHIFTED else ch), ch in SHIFTED)
