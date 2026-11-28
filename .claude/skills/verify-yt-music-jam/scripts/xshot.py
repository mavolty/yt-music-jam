#!/usr/bin/env python3
# Usage: xshot.py out.png  (screenshot of the whole X screen on $DISPLAY, 1280x900)
import ctypes, sys, zlib, struct
x = ctypes.cdll.LoadLibrary('libX11.so.6')
x.XOpenDisplay.restype = ctypes.c_void_p
x.XDefaultRootWindow.argtypes = [ctypes.c_void_p]; x.XDefaultRootWindow.restype = ctypes.c_ulong
class XImage(ctypes.Structure):
    _fields_ = [('width', ctypes.c_int), ('height', ctypes.c_int), ('xoffset', ctypes.c_int), ('format', ctypes.c_int), ('data', ctypes.POINTER(ctypes.c_ubyte)), ('byte_order', ctypes.c_int), ('bitmap_unit', ctypes.c_int), ('bitmap_bit_order', ctypes.c_int), ('bitmap_pad', ctypes.c_int), ('depth', ctypes.c_int), ('bytes_per_line', ctypes.c_int), ('bits_per_pixel', ctypes.c_int)]
x.XGetImage.restype = ctypes.POINTER(XImage)
x.XGetImage.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_int, ctypes.c_uint, ctypes.c_uint, ctypes.c_ulong, ctypes.c_int]
d = x.XOpenDisplay(None); root = x.XDefaultRootWindow(d)
W, H = 1280, 900
img = x.XGetImage(d, root, 0, 0, W, H, 0xFFFFFFFF, 2).contents
buf = ctypes.string_at(img.data, img.bytes_per_line * H)
raw = bytearray()
for y in range(H):
    raw.append(0); row = buf[y * img.bytes_per_line: y * img.bytes_per_line + W * 4]
    for i in range(0, W * 4, 4): raw += bytes((row[i + 2], row[i + 1], row[i]))
def chunk(t, data): return struct.pack('>I', len(data)) + t + data + struct.pack('>I', zlib.crc32(t + data) & 0xffffffff)
png = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', W, H, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(bytes(raw), 6)) + chunk(b'IEND', b'')
open(sys.argv[1], 'wb').write(png)
