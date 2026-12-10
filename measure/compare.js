import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright-core';
import { service } from '../dispatch/server.js';
import { browserWindow } from './window.js';

const WINDOW_LIMIT = 37 * 1024;

async function post(origin, body, operation = randomUUID()) {
  const response = await fetch(origin + '/api/actions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Water-Operation': operation },
    body: JSON.stringify(body),
  });
  const reply = await response.json();
  if (!response.ok) throw new Error(JSON.stringify(reply));
  return reply;
}

async function desk(origin) {
  return (await fetch(origin + '/api/desk')).json();
}

// 两位巡护员把同一片苗木各报一次：北组 1–20 床，南组 10–30 床。
async function declareBoth(origin) {
  const north = await post(origin, { action: 'declare', revision: 0, at: 0, plot: 'N1', group: '北组',
    beds: [{ from: 1, to: 20 }], deadline: 330, note: '北组巡护申报' });
  assert.equal(north.claim.demand, 200);
  const south = await post(origin, { action: 'declare', revision: 1, at: 1, plot: 'N1', group: '南组',
    beds: [{ from: 10, to: 30 }], deadline: 300, note: '南组巡护申报' });
  assert.equal(south.claim.demand, 210);
  return { north: north.claim.id, south: south.claim.id };
}

async function perform(page, label, at, memo, version, water) {
  await page.getByLabel('现场分钟').fill(String(at));
  if (water) await page.getByLabel(water.label).fill(String(water.liters));
  await page.getByLabel('办理说明').fill(memo);
  await page.getByRole('button', { name: label }).click();
  await page.locator('.mobile[data-revision="' + version + '"]').waitFor();
}

function transit(phase) {
  return phase.scripts.transfer + phase.data.transfer;
}

async function showcase(browser, mode, manifest, { cold = false, limit = false } = {}) {
  const local = service(resolve('dist', mode));
  await new Promise(done => local.listen(0, '127.0.0.1', done));
  const origin = 'http://127.0.0.1:' + local.address().port;
  const operator = await browserWindow(browser, false);
  const truck = await browserWindow(browser, true);
  const inspector = cold ? await browserWindow(browser, true) : null;
  try {
    const { north, south } = await declareBoth(origin);
    await operator.phase('井边预约', async () => {
      await operator.page.goto(origin);
      await operator.page.getByRole('heading', { name: '北梁养护站' }).waitFor();
      await operator.page.getByText('比较各车和地块').click();
      const summary = operator.page.getByRole('table', { name: '当前可办条件' });
      await summary.waitFor();
      assert.match(await summary.getByRole('row').filter({ hasText: '南沟幼苗区' })
        .filter({ hasText: '补水大车' }).innerText(), /不通行/);
      await operator.page.getByLabel('目标地块或申报').selectOption('claim:' + north);
      await operator.page.getByLabel('调度车辆').selectOption('V1');
      await operator.page.getByLabel('预约水量（升）').fill('200');
      await operator.page.getByLabel('预约说明').fill('北组先行出井');
      await operator.page.getByRole('button', { name: '确认预约' }).click();
      await operator.page.getByText('已创建预约 T0001').waitFor();
    }, true);
    await truck.phase('车辆冷开', async () => {
      await truck.page.goto(origin + '/mobile/V1');
      await truck.page.getByRole('heading', { name: '北梁幼苗区' }).waitFor();
      await truck.page.getByRole('button', { name: '井口取水' }).waitFor();
    }, true);
    await truck.phase('取水', async () => {
      await perform(truck.page, '井口取水', 3, '井口装水', 4);
      await truck.page.getByRole('button', { name: '确认实送' }).waitFor();
    });
    await operator.phase('出井后核定两组重合范围', async () => {
      await operator.page.getByRole('button', { name: '刷新井边账' }).click();
      await operator.page.getByText('巡护申报与核定').click();
      await operator.page.getByRole('heading', { name: '共同保苗核定' }).waitFor();
      await operator.page.getByLabel('申报之一').selectOption(north);
      await operator.page.getByLabel('申报之二').selectOption(south);
      await operator.page.getByLabel('核定分钟').fill('4');
      await operator.page.locator('fieldset[data-plot="N1"] input[name="from-N1"]').fill('10');
      await operator.page.locator('fieldset[data-plot="N1"] input[name="to-N1"]').fill('19');
      await operator.page.getByLabel('核定说明').fill('两组共同保苗十床');
      await operator.page.getByRole('button', { name: '确认核定' }).click();
      await operator.page.getByText(/共同保苗核定完成/).waitFor();
      const table = operator.page.getByRole('table', { name: '巡护申报与需水办理' });
      await table.waitFor();
      const rows = await table.getByRole('row').allInnerTexts();
      assert.match(rows.find(row => row.includes(north)), /本组剩余/);
      assert.match(rows.find(row => row.includes(south)), /本组剩余/);
      assert.ok(rows.some(row => row.includes('共同保苗') && row.includes('100 升')));
    });
    await truck.phase('核定后的收水资格与实送', async () => {
      await truck.page.getByRole('button', { name: '读取最新任务' }).click();
      await truck.page.locator('.mobile[data-revision="5"]').waitFor();
      await truck.page.getByText('本趟已装实物').waitFor();
      const body = await truck.page.locator('main').innerText();
      assert.match(body, /本趟已装实物\s*200 升/);
      assert.match(body, /当前收水资格\s*200 升/);
      assert.match(body, /能办的实送\s*200 升/);
      assert.match(body, /已装但核定范围外\s*0 升/);
      await truck.page.getByLabel('现场分钟').fill('40');
      await truck.page.getByLabel('实送升数').fill('120');
      await truck.page.getByLabel('办理说明').fill('先浇重合范围和本组剩余苗床');
      await truck.page.getByRole('button', { name: '确认实送' }).click();
      await truck.page.locator('.mobile[data-revision="6"]').waitFor();
    });
    await truck.phase('回井计量', async () => {
      await perform(truck.page, '结清回井', 80, '其余按回井清点', 7, { label: '回井升数', liters: 75 });
      await truck.page.getByRole('heading', { name: '暂无待办' }).waitFor();
    });
    const summary = await desk(origin);
    assert.deepEqual(summary.figures, { stock: 1195, usable: 1195, reserved: 0, cargo: 0,
      delivered: 120, lost: 5, starting: 1320 });
    // 先按苗床顺序浇完北组剩余 1–9 床，再由共同保苗承担 10–19 床中的 110 升。
    const shared = summary.claims.find(row => row.status === 'approved');
    assert.equal(shared.demand, 100);
    assert.equal(shared.delivered, 20);
    assert.equal(shared.pending, 80);
    const northRow = summary.claims.find(row => row.id === north);
    assert.equal(northRow.demand, 100);
    assert.equal(northRow.delivered, 100);
    assert.equal(northRow.pending, 0);
    const southRow = summary.claims.find(row => row.id === south);
    assert.equal(southRow.demand, 110);
    assert.equal(southRow.pending, 110);

    let basis;
    if (inspector) {
      await inspector.phase('井边冷开', async () => {
        await inspector.page.goto(origin);
        await inspector.page.getByRole('heading', { name: '北梁养护站' }).waitFor();
        const table = inspector.page.getByRole('table', { name: '巡护申报与需水办理' });
        await table.waitFor();
        const rows = await table.getByRole('row').allInnerTexts();
        const shared = rows.find(row => row.includes('共同保苗'));
        assert.match(shared, /100 升\s+20 升\s+0 升\s+0 升\s+80 升/);
        const northRow = rows.find(row => row.startsWith('C001'));
        assert.match(northRow, /本组剩余/);
        assert.match(northRow, /100 升\s+100 升\s+0 升\s+0 升\s+0 升/);
        const southRow = rows.find(row => row.startsWith('C002'));
        assert.match(southRow, /本组剩余/);
        assert.match(southRow, /110 升\s+0 升\s+0 升\s+0 升\s+110 升/);
        const done = await inspector.page.getByRole('table', { name: '本班任务' }).innerText();
        assert.match(done, /T0001/);
        assert.match(done, /已回井/);
        await inspector.page.getByLabel('目标地块或申报').selectOption('claim:' + south);
        await inspector.page.getByLabel('调度车辆').selectOption('V3');
        await inspector.page.getByRole('button', { name: '查询建议' }).click();
        await inspector.page.getByText(/可约 110 升 至 110 升/).waitFor();
        assert.equal(await inspector.page.getByRole('button', { name: '确认预约' }).isEnabled(), true);
      }, true);
      await inspector.phase('续约南组剩余', async () => {
        await inspector.page.getByLabel('预约水量（升）').fill('110');
        await inspector.page.getByLabel('预约说明').fill('冷开后续约南组剩余');
        await inspector.page.getByRole('button', { name: '确认预约' }).click();
        await inspector.page.getByText(/已创建预约 T0002/).waitFor();
      });
      basis = await inspector.phase('打开核定依据', async () => {
        await inspector.page.getByRole('link', { name: shared.id, exact: true }).first().click();
        await inspector.page.getByRole('heading', { name: '核定依据' }).waitFor();
        const scope = inspector.page.getByRole('table', { name: '申报与受益范围' });
        await scope.waitFor();
        const body = await scope.innerText();
        assert.match(body, /10–14、15–19/);
        assert.match(body, /100 升/);
        assert.match(body, /共同保苗/);
        const href = await inspector.page.getByRole('link', { name: '查看同版本班次证据' })
          .getAttribute('href');
        return { body, href };
      });
      assert.match(basis.body, /100 升/);
    }
    const small = await truck.report();
    const wide = await operator.report();
    assert.deepEqual(small.error, []);
    assert.deepEqual(wide.error, []);
    assert.ok(small.phases.every(row => !row.overflow));
    let opening = null;
    if (inspector) {
      const check = await inspector.report();
      assert.deepEqual(check.error, []);
      assert.ok(check.phases.every(row => !row.overflow));
      opening = check.phases.find(row => row.name === '井边冷开');
      if (limit) {
        assert.ok(transit(opening) <= WINDOW_LIMIT, '首屏脚本与业务响应 ' + transit(opening)
          + ' 字节超过 ' + WINDOW_LIMIT + ' 字节');
      }
      const basisPhase = check.phases.find(row => row.name === '打开核定依据');
      const claimsChunk = manifest.files.find(row => row.source.includes('handheld/claims-view.js'));
      assert.ok(basisPhase.scripts.runs.some(row => row.path === claimsChunk.href));
    }
    return { small, operator: wide, totals: summary.figures, basis, opening };
  } finally {
    await Promise.all([truck.close(), operator.close(), inspector?.close()].filter(Boolean));
    local.closeAllConnections();
    await new Promise(done => local.close(done));
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? undefined,
  args: ['--no-sandbox', '--disable-dev-shm-usage'] });
try {
  const manifest = JSON.parse(await readFile('dist/split/manifest.json', 'utf8'));
  const singleManifest = JSON.parse(await readFile('dist/single/manifest.json', 'utf8'));
  const split = await showcase(browser, 'split', manifest, { cold: true, limit: true });
  const single = await showcase(browser, 'single', singleManifest, { cold: true });
  assert.deepEqual(split.totals, single.totals);
  assert.equal(split.basis.body, single.basis.body);
  assert.equal(split.basis.href, single.basis.href);
  const entry = manifest.entry;
  assert.deepEqual(split.small.phases[0].scripts.runs.map(row => row.path), [entry]);
  assert.deepEqual(split.small.phases[0].data.runs.map(row => row.path), ['/api/vehicle/V1']);
  assert.ok(split.small.phases[0].scripts.body < single.small.phases[0].scripts.body * .65);
  assert.ok(transit(single.opening) > transit(split.opening));
  console.log(JSON.stringify({
    chromium: browser.version(),
    cold: {
      split: { scripts: split.opening.scripts.transfer, data: split.opening.data.transfer,
        wire: transit(split.opening) },
      single: { scripts: single.opening.scripts.transfer, data: single.opening.data.transfer,
        wire: transit(single.opening) },
      limit: WINDOW_LIMIT,
    },
    results: [split, single],
  }, null, 2));
} finally { await browser.close(); }
