"""Layout assertions from live DOM geometry (no vision needed).
Checks: no text clipping, no overlap, equal-height readout cells, control rows,
one geometry for both A/B panes, nothing outside the viewport."""
import base64, json, os, socket, struct, subprocess, time, urllib.request
from urllib.parse import urlparse

PORT = 9224
CHR = '/root/.cache/ms-playwright/chromium-1255/chrome-linux-arm64/chrome'

def session(width, height, dsf=1):
    prof = f'/tmp/chrlay{width}'
    subprocess.run(['rm', '-rf', prof], check=False)
    p = subprocess.Popen([CHR, '--headless=new', '--no-sandbox', '--disable-gpu',
                          '--disable-dev-shm-usage', f'--user-data-dir={prof}',
                          f'--remote-debugging-port={PORT}', f'--window-size={width},{height}',
                          'about:blank'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    tgt = None
    for _ in range(80):
        try:
            tgt = json.load(urllib.request.urlopen(f'http://127.0.0.1:{PORT}/json/list'))
            if any(t['type'] == 'page' for t in tgt):
                break
        except Exception:
            pass
        time.sleep(0.3)
    ws_url = [t for t in tgt if t['type'] == 'page'][0]['webSocketDebuggerUrl']
    u = urlparse(ws_url)
    s = socket.create_connection((u.hostname, u.port))
    key = base64.b64encode(os.urandom(16)).decode()
    s.sendall((f'GET {u.path} HTTP/1.1\r\nHost: {u.hostname}:{u.port}\r\nUpgrade: websocket\r\n'
               f'Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n').encode())
    buf = b''
    while b'\r\n\r\n' not in buf:
        buf += s.recv(4096)

    def send(obj):
        data = json.dumps(obj).encode()
        hdr = bytearray([0x81]); n = len(data)
        if n < 126: hdr.append(0x80 | n)
        elif n < 65536: hdr.append(0x80 | 126); hdr += struct.pack('>H', n)
        else: hdr.append(0x80 | 127); hdr += struct.pack('>Q', n)
        mask = os.urandom(4); hdr += mask
        s.sendall(bytes(hdr) + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def recv():
        h = s.recv(2)
        if not h: return None
        ln = h[1] & 0x7F
        if ln == 126: ln = struct.unpack('>H', s.recv(2))[0]
        elif ln == 127: ln = struct.unpack('>Q', s.recv(8))[0]
        data = b''
        while len(data) < ln: data += s.recv(ln - len(data))
        return json.loads(data)

    mid = 0
    def call(method, params=None, timeout=45):
        nonlocal mid
        mid += 1
        send({'id': mid, 'method': method, 'params': params or {}})
        t0 = time.time()
        while time.time() - t0 < timeout:
            m = recv()
            if m and m.get('id') == mid:
                return m.get('result', {})
        raise TimeoutError(method)

    call('Page.enable'); call('Runtime.enable')
    call('Emulation.setDeviceMetricsOverride', {'width': width, 'height': height,
                                                'deviceScaleFactor': dsf, 'mobile': width < 600})
    call('Page.navigate', {'url': 'http://127.0.0.1:8123/index.html'})
    time.sleep(2.0)
    return p, call

SETUP = """(async () => {
  const b = await (await fetch('/tests/fixture_small.jpg')).blob();
  await window.__app.acceptFile(new File([b], 'fixture_small.jpg', {type:'image/jpeg'}));
  for (let i=0;i<300;i++){ const s=window.__app.state; if(!s.busy&&!s.queued&&s.result) break; await new Promise(r=>setTimeout(r,100)); }
  await new Promise(r=>setTimeout(r,500));
})()"""

PROBE = r"""(() => {
  const rect = (e) => { const b = e.getBoundingClientRect();
    return { x: +b.x.toFixed(1), y: +b.y.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1) }; };
  const clipped = [];
  const els = [...document.querySelectorAll('button, .cell .v, .cell .k, .cell .sub, .wordmark, .splitlabels span, .foot span, .notes h2, .notes p, .masthead nav a')];
  for (const e of els) {
    if (e.scrollWidth > e.clientWidth + 1 || e.scrollHeight > e.clientHeight + 1) {
      clipped.push({ tag: e.tagName, cls: e.className, txt: (e.textContent||'').trim().slice(0,34),
                     sw: e.scrollWidth, cw: e.clientWidth, sh: e.scrollHeight, ch: e.clientHeight });
    }
  }
  const cells = [...document.querySelectorAll('.cell')].map(e => ({ ...rect(e), k: e.querySelector('.k').textContent.trim() }));
  const byRow = {};
  for (const c of cells) { const y = c.y; if (!byRow[y]) byRow[y] = []; byRow[y].push(c); }
  const rowHeights = Object.entries(byRow).map(([y, list]) => ({ y: +y, h: list.map(c => c.h), ks: list.map(c => c.k) }));
  const ctrl = [...document.querySelectorAll('.controls > *')].filter(e => e.offsetParent !== null)
                 .map(e => ({ ...rect(e), tag: e.tagName, txt: (e.textContent||'').trim().slice(0,12) }));
  const ctrlRows = {};
  for (const c of ctrl) { const y = Math.round(c.y); if (!ctrlRows[y]) ctrlRows[y] = []; ctrlRows[y].push(c); }
  const overlap = [];
  for (let i = 0; i < ctrl.length; i++) for (let j = i + 1; j < ctrl.length; j++) {
    const a = ctrl[i], b = ctrl[j];
    const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
    const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    if (ox > 1 && oy > 1) overlap.push([a.txt || a.tag, b.txt || b.tag]);
  }
  const src = document.getElementById('srcCanvas'), res = document.getElementById('resultCanvas');
  const outOfBounds = [...document.querySelectorAll('.shell *')].filter(e => {
    const b = e.getBoundingClientRect();
    return b.width > 0 && (b.right > innerWidth + 1 || b.left < -1);
  }).map(e => ({ tag: e.tagName, cls: e.className, r: rect(e) })).slice(0, 6);
  return {
    clipped, rowHeights, ctrlRows: Object.entries(ctrlRows).map(([y, l]) => ({ y: +y, items: l.length, txt: l.map(c => c.txt) })),
    overlap, outOfBounds,
    panes: { same: src.width === res.width && src.height === res.height,
             srcCss: [src.style.width, src.style.height], resCss: [res.style.width, res.style.height] },
    splitbarVisible: getComputedStyle(document.querySelector('.splitbar')).display,
    splitLabelsVisible: getComputedStyle(document.querySelector('.splitlabels')).display,
    stageH: rect(document.getElementById('stage')).h,
    readoutH: rect(document.querySelector('.readout')).h,
    docW: document.documentElement.scrollWidth, winW: innerWidth,
    minTap: Math.min(...[...document.querySelectorAll('button')].map(b => b.getBoundingClientRect().height)),
    contrast: (() => {
      const cs = getComputedStyle(document.querySelector('.foot span'));
      return { color: cs.color, size: cs.fontSize };
    })(),
  };
})()"""

for w, h in [(1280, 900), (768, 1024), (390, 844)]:
    proc, call = session(w, h)
    def js(expr, awaitp=True):
        r = call('Runtime.evaluate', {'expression': expr, 'awaitPromise': awaitp,
                                      'returnByValue': True, 'userGesture': True})
        if r.get('exceptionDetails'):
            raise RuntimeError(json.dumps(r['exceptionDetails'])[:300])
        return r.get('result', {}).get('value')
    js(SETUP)
    g = js(PROBE)
    print(f'\n=== {w}x{h} ===')
    print('clipped       :', json.dumps(g['clipped']))
    print('readout rows  :', json.dumps(g['rowHeights']))
    print('control rows  :', json.dumps(g['ctrlRows']))
    print('overlaps      :', json.dumps(g['overlap']))
    print('outOfBounds   :', json.dumps(g['outOfBounds']))
    print('panes         :', json.dumps(g['panes']), 'bar:', g['splitbarVisible'], 'labels:', g['splitLabelsVisible'])
    print('stage/readout :', g['stageH'], '/', g['readoutH'], ' docW', g['docW'], 'winW', g['winW'], ' minTap', g['minTap'])
    print('foot contrast :', json.dumps(g['contrast']))
    proc.kill()
