// Disposable Windows Chrome harness. No credentials in argv, stdout or evidence.
const { spawn } = require('node:child_process');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve, dirname } = require('node:path');
const { createInterface } = require('node:readline');

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, timeout = 25000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await pause(125);
  }
  throw Error('Browser condition timed out');
}

async function main() {
  const profile = await mkdtemp(join(tmpdir(), 'CargoPilot-rendered-'));
  const chrome = spawn(join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'), [
    '--headless=new', '--remote-debugging-port=0', '--disable-background-networking',
    '--disable-sync', '--no-first-run', '--no-default-browser-check', '--user-data-dir=' + profile, 'about:blank',
  ], { cwd: tmpdir(), stdio: 'ignore', windowsHide: true });
  let ws, serial = 0, stage = 'chrome-start';
  const requests = new Map();
  try {
    const port = await until(async () => {
      try { return (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]; } catch { return false; }
    });
    const pages = await fetch('http://127.0.0.1:' + port + '/json/list').then(r => r.json());
    ws = new WebSocket(pages.find(page => page.type === 'page').webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    let lastStream = null, receiving = false, warehouseId, selected, reads = 0, checkpoint = 0;
    let secondaryOrder, secondaryReads = 0, secondaryCheckpoint = 0;
    ws.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      if (message.id) {
        const callback = requests.get(message.id);
        requests.delete(message.id);
        callback?.(message);
      }
      if (receiving && message.method === 'Network.requestWillBeSent') {
        const url = new URL(message.params.request.url);
        if (url.pathname === '/api/freshness/snapshot') {
          if (url.searchParams.get('orderId') === selected) reads++;
          if (url.searchParams.get('orderId') === secondaryOrder) secondaryReads++;
        }
      }
      if (message.method === 'Network.responseReceived' && new URL(message.params.response.url).pathname === '/api/freshness/stream')
        lastStream = message.params.response.status;
    });
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++serial;
      const timer = setTimeout(() => { requests.delete(id); reject(Error('Browser command timed out')); }, 35000);
      requests.set(id, response => {
        clearTimeout(timer);
        if (response.error) reject(Error('Browser command failed'));
        else resolve(response.result);
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async expression => {
      const value = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (value.exceptionDetails) throw Error('Browser evaluation failed');
      return value.result.value;
    };
    const goto = async url => {
      const result = await cdp('Page.navigate', { url });
      if (result.errorText) throw Error('Browser could not navigate');
    };
    const detail = () => receiving ? '[aria-label="Parcel receiving and exceptions"]' : '[aria-label="Published route"]';
    const route = (id, scope = warehouseId) => receiving
      ? '/dashboard/freshness-receiving-test?orderId=' + encodeURIComponent(id) + '&warehouseId=' + encodeURIComponent(scope)
      : '/dashboard/linehaul?trip=' + encodeURIComponent(id);
    const rendered = (status, reference) => until(() => evaluate(`
      document.querySelector(${JSON.stringify(receiving ? '[data-testid="receiving-freshness"]' : '[data-testid="trip-freshness"]')})?.textContent.includes(${JSON.stringify(status)})
        && (!${JSON.stringify(reference ?? '')} || document.querySelector(${JSON.stringify(receiving ? '.pr-workspace h2' : 'main h1')})?.textContent.includes(${JSON.stringify(reference ?? '')}))
    `));
    await cdp('Network.enable');
    for await (const line of createInterface({ input: process.stdin })) {
      const command = JSON.parse(line);
      stage = command.step;
      if (stage === 'open') {
        const { origin, cookie, trip, reference } = command;
        receiving = command.receiving === true; warehouseId = command.warehouseId; selected = trip;
        if (!/^http:\/\/localhost:\d+$/.test(origin)) throw Error('Disposable browser origin required');
        const result = await cdp('Network.setCookie', { name: '__Host-cargopilot', value: cookie, url: origin,
          httpOnly: true, secure: true, sameSite: 'Strict', path: '/' });
        if (!result.success) throw Error('Could not establish test browser cookie');
        await goto(origin + '/api/auth/session');
        await until(() => evaluate('document.body?.innerText.includes("nonce")'));
        await evaluate(`(() => {
          const session = JSON.parse(document.body.innerText);
          if (!session.user || session.token || session.refreshToken) throw Error('Invalid public session');
          localStorage.setItem('cp_auth_session_v1', JSON.stringify(session));
        })()`);
        await goto(origin + route(trip));
        await rendered('Live updates', reference);
        if (lastStream !== 200 || await evaluate('document.cookie.includes("__Host-cargopilot")')) throw Error('Cookie SSE not confirmed');
      } else if (stage === 'open-secondary') {
        secondaryOrder = command.orderId;
        await evaluate(`(() => {
          const frame = document.createElement('iframe');
          frame.id = 'disposable-secondary-receiving';
          frame.width = '800';
          frame.height = '600';
          frame.src = ${JSON.stringify(route(secondaryOrder))};
          document.body.append(frame);
        })()`);
        await until(() => evaluate(`
          document.querySelector('#disposable-secondary-receiving')?.contentDocument
            ?.querySelector('[data-testid="receiving-freshness"]')?.textContent.includes('Live updates')
        `));
        if (!secondaryReads) throw Error('Secondary snapshot counter missing');
      } else if (stage === 'count-start') {
        checkpoint = reads;
        secondaryCheckpoint = secondaryReads;
        if (checkpoint < 1) throw Error('Receiving snapshot counter missing');
      } else if (stage === 'count-unchanged') {
        await pause(1800);
        if (reads !== checkpoint || secondaryReads !== secondaryCheckpoint) throw Error('Unexpected receiving refetch');
      } else if (stage === 'refetch' && receiving) {
        await until(() => evaluate(`document.querySelector('.pr-workspace .pr-card p')?.textContent.match(/(?:^|\\D)(\\d+) accepted/)?.[1] === ${JSON.stringify(String(command.accepted ?? 1))}`));
        if (reads <= checkpoint) throw Error('Receiving refetch was not recorded');
        if (secondaryOrder) {
          await until(() => evaluate(`
            document.querySelector('#disposable-secondary-receiving')?.contentDocument
              ?.querySelector('.pr-workspace .pr-card p')?.textContent.match(/(?:^|\\D)(\\d+) accepted/)?.[1]
                === ${JSON.stringify(String(command.secondaryAccepted))}
          `));
          if (secondaryReads <= secondaryCheckpoint) throw Error('Secondary receiving refetch was not recorded');
        }
      } else if (stage === 'refetch') {
        await until(() => evaluate(`Array.from(document.querySelectorAll('main .lh-card p')).some(node => node.textContent.trim() === 'accepted')`));
      } else if (stage === 'switch') {
        selected = command.trips.at(-1);
        await evaluate(`(() => {
          for (const path of ${JSON.stringify(command.trips.map(id => route(id)))}) history.pushState(null, '', path);
        })()`);
        await rendered('Live updates', command.reference);
      } else if (stage === 'switch-denied') {
        await evaluate(`history.pushState(null, '', ${JSON.stringify(route(command.trip, command.warehouseId))})`);
        await rendered(receiving ? 'Receiving access ended' : 'Trip access ended');
        if (await evaluate(`!!document.querySelector(${JSON.stringify(detail())})`)) throw Error('Out-of-scope trip retained data');
      } else if (stage === 'stale') {
        await rendered(receiving ? 'Receiving updates delayed' : 'Trip updates delayed', command.reference);
        if (!await evaluate(`!!document.querySelector(${JSON.stringify(detail())})`)) throw Error('Stale trip read was unexpectedly discarded');
        await rendered('Live updates', command.reference);
      } else if (stage === 'suspend') {
        await evaluate(`(() => {
          Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
          document.dispatchEvent(new Event('visibilitychange'));
        })()`);
        await rendered(receiving ? 'Checking parcel receiving' : 'Checking trip details');
        if (await evaluate(`!!document.querySelector(${JSON.stringify(detail())})`)) throw Error('Suspended trip retained data');
      } else if (stage === 'unavailable' || stage === 'polling') {
        await cdp('Network.setBlockedURLs', { urls: [
          '*/api/freshness/stream*', '*/api/freshness/snapshot*',
          ...(stage === 'unavailable' ? [receiving ? '*/api/orders/*/parcel-receiving*' : '*/api/linehaul/trips/*'] : []),
        ] });
        await evaluate(`(() => {
          delete document.visibilityState;
          document.dispatchEvent(new Event('visibilitychange'));
        })()`);
        await rendered(stage === 'unavailable' ? receiving ? 'Receiving details unavailable' : 'Trip details unavailable' : receiving ? 'Polling · Receiving current' : 'Polling · Trip current',
          stage === 'polling' ? command.reference : undefined);
      } else if (stage === 'resume') {
        await cdp('Network.setBlockedURLs', { urls: [] });
        await evaluate(`(() => {
          delete document.visibilityState;
          document.dispatchEvent(new Event('visibilitychange'));
        })()`);
        await rendered('Live updates', command.reference);
      } else if (stage === 'context') {
        const { origin, cookie } = command;
        if (!/^http:\/\/localhost:\d+$/.test(origin)) throw Error('Disposable browser origin required');
        await cdp('Network.setCookie', { name: '__Host-cargopilot', value: cookie, url: origin,
          httpOnly: true, secure: true, sameSite: 'Strict', path: '/' });
        await evaluate(`Array.from(document.querySelectorAll('button')).find(button => button.textContent.trim() === 'Refresh')?.click()`);
      } else if (stage === 'deny') {
        await rendered(receiving ? 'Receiving access ended' : 'Trip access ended');
        if (await evaluate(`!!document.querySelector(${JSON.stringify(detail())})`)) throw Error('Denied trip retained data');
      } else if (stage === 'logout') {
        const status = await evaluate(`(async () => {
          const session = await fetch('/api/auth/session').then(r => r.json());
          const context = JSON.stringify(['id','tenantId','tenantMembershipId','companyId','companyMembershipId'].map(key => session.user[key]));
          const logout = await fetch('/api/auth/logout', { method: 'POST', headers: {
            'X-Session-Context': context, 'X-CSRF-Token': session.csrf, 'Content-Type': 'application/json',
          }, body: '{}' });
          return logout.status;
        })()`);
        if (status !== 200) throw Error('BFF logout unconfirmed');
      } else if (stage === 'stop') break;
      else throw Error('Unknown browser command');
      console.log(JSON.stringify({ step: stage, passed: true }));
    }
  } catch (error) {
    const allowed = ['Browser condition timed out', 'Browser evaluation failed', 'Browser command failed', 'Stale trip read was unexpectedly discarded'];
    console.error(JSON.stringify({ step: stage, passed: false, reason: allowed.includes(error?.message) ? error.message : 'Browser check failed' }));
    process.exitCode = 1;
  } finally {
    ws?.close();
    if (chrome.exitCode === null) {
      chrome.kill();
      await Promise.race([new Promise(resolve => chrome.once('exit', resolve)), pause(3000)]);
    }
    const target = resolve(profile);
    if (dirname(target) === resolve(tmpdir()) && /^CargoPilot-rendered-/.test(target.split(/[\\/]/).at(-1))) {
      await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
    }
  }
}
void main();
