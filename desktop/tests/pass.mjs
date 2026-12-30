import { chromium, expect } from '@playwright/test';
import { fileURLToPath } from 'node:url';

const site = 'https://biscuit-pass.test';
const api = 'https://api.feiyuz123.com/v1';
const key = 'biscuit-pass-pending-order';
const token = 'biscuit_' + 'a'.repeat(64);
const order = {
  order_id: '949aeeb5-f516-41dd-b4c2-85c554652350', claim_secret: 'c'.repeat(64),
  plan_key: 'max', provider: 'creem', checkout_url: 'https://checkout.creem.io/payment/fixture',
  expires_at: new Date(Date.now() + 7_200_000).toISOString(),
};
const contentTypes = { css:'text/css', html:'text/html', js:'text/javascript', svg:'image/svg+xml' };
const browser = await chromium.launch();
const context = await browser.newContext({ viewport:{ width:390, height:844 }, isMobile:true, hasTouch:true });
const page = await context.newPage();
let createCount = 0;
let claimCount = 0;
let claim = { json:{ status:'pending' } };
let plansAvailable = true;

try {
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin === site) {
      const path = url.pathname === '/pass' ? '/pass.html' : url.pathname;
      const file = fileURLToPath(new URL('../../site/public' + path, import.meta.url));
      await route.fulfill({ path:file, contentType:contentTypes[path.split('.').at(-1)] }).catch(() => route.abort());
    } else if (url.href === api + '/plans') {
      await route.fulfill({ json:{ plans:[{ plan_key:'max' }], checkout_enabled:plansAvailable } });
    } else if (url.href === api + '/orders') {
      expect(route.request().postDataJSON()).toEqual({ plan_key:'max' });
      createCount++;
      await route.fulfill({ status:201, json:{ ...order, limit_usd:11 } });
    } else if (url.href === api + '/orders/claim') {
      expect(route.request().postDataJSON()).toEqual({ order_id:order.order_id, claim_secret:order.claim_secret });
      claimCount++;
      await route.fulfill(claim);
    } else if (url.href === api + '/fx') await route.fulfill({ json:{ rate:6.68 } });
    else await route.abort();
  });
  await context.addInitScript(() => {
    window.open = () => null;
    Object.defineProperty(navigator, 'clipboard', { value:{ async writeText(value) { window.copiedPass = value; } } });
  });
  const buy = page.locator('#pass-buy');
  const cancel = page.locator('#pass-cancel');
  const status = page.locator('#pass-checkout-status');
  const payLink = page.locator('#pass-pay-link');
  const pending = tab => tab.evaluate(key => JSON.parse(localStorage.getItem(key)), key);
  const seed = raw => page.evaluate(([key, raw]) => localStorage.setItem(key, raw), [key, raw]);
  const selectMax = () => page.locator('[data-card-tier="max"]').click();
  const assertNoSecrets = async tab => {
    const text = await tab.evaluate(() => JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]));
    expect(text).not.toMatch(/claim_secret|biscuit_[a-f0-9]{64}/i);
    expect(await pending(tab)).toBeNull();
  };
  const assertNoOverflow = async () => {
    expect(await page.evaluate(() => document.documentElement.clientWidth)).toBe(390);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  };

  await page.goto(site + '/pass');
  await assertNoOverflow();
  await selectMax();
  await buy.click();
  await expect(payLink).toHaveAttribute('href', order.checkout_url);
  await expect.poll(() => claimCount).toBe(1);
  expect(await pending(page)).toEqual(order);
  await assertNoOverflow();
  plansAvailable = false;
  await page.goto(site + '/pass?checkout_id=fixture&status=paid');
  await expect.poll(() => claimCount).toBe(2);
  await expect(page.locator('#card-stage')).toHaveAttribute('data-tier', 'max');
  await expect(status).toHaveText('等待付款确认…');
  await expect(payLink).toHaveAttribute('href', order.checkout_url);
  await expect(cancel).toBeVisible();

  claim = { json:{ status:'claimed', token, limit_usd:11 } };
  await page.reload();
  const reveal = page.getByRole('dialog', { name:'Biscuit Pass 已领取' });
  await expect(reveal).toBeVisible();
  const card = reveal.locator('.card-stage[data-tier="max"]');
  await expect(card).toContainText('$11.00');
  await card.click();
  await expect(card).toHaveAttribute('aria-pressed', 'true');
  await reveal.getByRole('button', { name:'复制备份兑换码' }).click();
  expect(await page.evaluate(() => window.copiedPass)).toBe(token);
  expect(await page.locator('body').innerText()).not.toContain(token);
  expect(createCount).toBe(1);
  await assertNoSecrets(page);
  await assertNoOverflow();
  await reveal.getByRole('button', { name:'开始使用' }).click();

  claim = { json:{ status:'pending' } };
  plansAvailable = true;
  await page.reload();
  await selectMax();
  await buy.click();
  await expect(payLink).toBeVisible();
  await cancel.click();
  const afterCancel = claimCount;
  await assertNoSecrets(page);
  await page.reload();
  await expect(cancel).toBeHidden();
  expect(claimCount).toBe(afterCancel);

  for (const raw of ['', '{oops', ...[
    { expires_at:new Date(0).toISOString() }, { expires_at:123 }, { plan_key:'__proto__' },
    { order_id:'-'.repeat(36) }, { claim_secret:'g'.repeat(64) }, { provider:'other' },
    { checkout_url:'http://checkout.creem.io/fixture' }, { checkout_url:'https://creem.io.evil.test/fixture' },
    { checkout_url:'https://checkout.creem.io:443/fixture' }, { checkout_url:'https://x@checkout.creem.io/fixture' },
    { checkout_url:'https://checkout.creem.io/' + '%63'.repeat(64) }, { token },
  ].map(change => JSON.stringify({ ...order, ...change }))]) {
    await seed(raw);
    await page.reload();
    await assertNoSecrets(page);
    await expect(cancel).toBeHidden();
    expect(claimCount).toBe(afterCancel);
  }

  await seed(JSON.stringify(order));
  claim = { status:404, json:{ error:'missing' } };
  await page.reload();
  await expect(status).toHaveText('没有找到付款订单，或领取凭据无效。');
  await assertNoSecrets(page);

  await seed(JSON.stringify(order));
  claim = { json:{ status:'pending' } };
  await page.reload();
  await expect(status).toHaveText('等待付款确认…');
  const returnTab = await context.newPage();
  claim = { json:{ status:'claimed', token } };
  await returnTab.goto(site + '/pass?checkout_id=fixture');
  await expect(returnTab.getByRole('dialog', { name:'Biscuit Pass 已领取' })).toBeVisible();
  await expect(cancel).toBeHidden();
  await expect(status).not.toContainText(/已领取|无效|重试/);
  await expect(reveal).toBeHidden();
  await assertNoSecrets(returnTab);
  await assertNoSecrets(page);
  console.log('PASS mobile checkout resumption, 3D reveal, cancellation, invalid storage, terminal error and cross-tab completion');
} finally {
  await browser.close();
}
