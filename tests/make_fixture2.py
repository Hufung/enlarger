"""Second/third fixture family for HOLD-OUT validation: a smooth low-detail
portrait-ish scene (worst case for halos) and a screenshot-like text panel
(the case users actually want Crisp/Clear for)."""
from PIL import Image, ImageDraw, ImageFilter, ImageFont

F = '/usr/share/fonts/truetype/dejavu/'

# ── A. smooth portrait-like: big soft gradients, skin tones, one sharp catchlight
W, H = 420, 300
im = Image.new('RGB', (W, H), (214, 176, 152))
d = ImageDraw.Draw(im)
for r in range(260, 0, -2):
    t = r / 260
    d.ellipse([W / 2 - r * 0.62, H / 2 - r * 0.9, W / 2 + r * 0.62, H / 2 + r * 0.9],
              fill=(int(120 + 100 * (1 - t)), int(90 + 80 * (1 - t)), int(80 + 60 * (1 - t))))
d.ellipse([150, 90, 172, 112], fill=(250, 248, 240))  # catchlight: hard edge, tiny
d.ellipse([248, 90, 270, 112], fill=(250, 248, 240))
d.arc([160, 150, 260, 210], 20, 160, fill=(120, 70, 64), width=4)
im = im.filter(ImageFilter.GaussianBlur(0.8))
im.resize((210, 150), Image.LANCZOS).save('/root/enlarger/tests/fixture_smooth.jpg', quality=76)

# ── B. screenshot-like: flat panels, crisp 12px type, 1px rules
W, H = 520, 360
im = Image.new('RGB', (W, H), (250, 250, 252))
d = ImageDraw.Draw(im)
f13 = ImageFont.truetype(F + 'DejaVuSans.ttf', 13)
f11 = ImageFont.truetype(F + 'DejaVuSans.ttf', 11)
fb = ImageFont.truetype(F + 'DejaVuSans-Bold.ttf', 15)
d.rectangle([0, 0, W, 34], fill=(38, 40, 46))
d.text((14, 10), 'Settings — Account', font=fb, fill=(240, 240, 244))
y = 56
for i, (k, v) in enumerate([('Display name', 'hufung'), ('Email', 'h@example.com'),
                            ('Two-factor', 'Enabled'), ('Sessions', '3 active'),
                            ('Plan', 'Free'), ('Region', 'Hong Kong')]):
    d.text((20, y), k, font=f13, fill=(52, 56, 64))
    d.text((300, y), v, font=f11, fill=(110, 114, 122))
    d.line([(20, y + 24), (W - 20, y + 24)], fill=(226, 228, 234), width=1)
    y += 44
d.rectangle([20, y + 6, 150, y + 36], fill=(36, 96, 220))
d.text((52, y + 14), 'Save changes', font=f11, fill=(255, 255, 255))
im.resize((260, 180), Image.LANCZOS).filter(ImageFilter.GaussianBlur(0.35)) \
  .save('/root/enlarger/tests/fixture_ui.png')
print('smooth + ui fixtures written')
