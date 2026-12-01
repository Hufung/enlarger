"""Build a realistic 'small photo' fixture: sharp scene -> genuine JPEG at low
resolution -> the pipeline's real input. Synthetic scene, no external assets."""
from PIL import Image, ImageDraw, ImageFilter
import math, sys

W, H = 900, 640
im = Image.new('RGB', (W, H), (232, 226, 214))
d = ImageDraw.Draw(im)

# sky gradient
for y in range(H):
    t = y / H
    d.line([(0, y), (W, y)], fill=(int(120 + 60 * t), int(160 + 50 * t), int(200 + 30 * (1 - t))))

# sun
d.ellipse([640, 60, 780, 200], fill=(252, 232, 180))

# far hills
d.polygon([(0, 420), (180, 300), (340, 420)], fill=(86, 118, 96))
d.polygon([(220, 440), (430, 280), (640, 440)], fill=(64, 96, 82))
d.polygon([(520, 450), (760, 320), (900, 450)], fill=(72, 104, 88))

# mid ground
d.rectangle([0, 430, W, H], fill=(146, 160, 108))
for i in range(70):
    x = (i * 97) % W
    y = 440 + (i * 53) % 180
    r = 6 + (i * 7) % 9
    d.ellipse([x, y, x + r * 2, y + r], fill=(112 + (i * 13) % 30, 132 + (i * 17) % 26, 82 + (i * 11) % 20))

# a building with windows (the detail that should survive)
d.rectangle([120, 300, 300, 470], fill=(196, 184, 168))
d.rectangle([110, 288, 310, 306], fill=(120, 96, 88))
for row in range(4):
    for col in range(4):
        x = 136 + col * 40
        y = 320 + row * 34
        d.rectangle([x, y, x + 26, y + 20], fill=(58, 74, 96) if (row + col) % 3 else (222, 200, 140))

# high-frequency foliage + text, the things that get destroyed by a naive stretch
for i in range(260):
    x = (i * 61) % W
    y = 460 + (i * 37) % 170
    d.line([(x, y), (x + 3, y - 5)], fill=(70, 96, 62), width=1)

# small text block (needs a font; DejaVu is present on this host)
from PIL import ImageFont
f = ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf', 20)
d.text((360, 372), 'ENLARGER TEST TARGET', font=f, fill=(28, 30, 34))
f2 = ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', 13)
d.text((360, 400), 'fine text at 13px — should stay readable after 2x', font=f2, fill=(40, 44, 50))

# fine grid, 1px lines — surviving these means the kernel is not blurring
for x in range(700, 880, 6):
    d.line([(x, 470), (x, 610)], fill=(250, 250, 250), width=1)

sharp = im

# The 'real' input: a genuinely small, genuinely soft photo (like a chat-app copy)
small = sharp.resize((300, 213), Image.LANCZOS)
small = small.filter(ImageFilter.GaussianBlur(0.6))
small.save('/root/enlarger/tests/fixture_small.jpg', quality=72)
print('small', small.size)
sharp.resize((1200, 853), Image.LANCZOS).save('/root/enlarger/tests/fixture_reference.jpg', quality=92)
print('reference 1200x853 written')
