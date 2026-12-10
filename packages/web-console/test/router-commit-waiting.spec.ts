import {expect, test} from '@playwright/test';
import {FIXTURE_TOKEN} from './preview.mjs';

test('Router requests only 30 recent records, with no older reads until requested', async ({page}) => {
  const reads: Array<{limit: string | null; before: string | null}> = [];
  await page.route('**/api/router/session?*', route => {
    const q = new URL(route.request().url()).searchParams;
    if (q.has('events')) return route.abort();
    const before = q.get('before'), checkpoint = q.get('checkpoint');
    reads.push({limit:q.get('limit'), before});
    return route.fulfill({json:{
      status:'ready', scope:'global-router-transcript', revision:'window-fixture', checkpoint:'window-checkpoint',
      before:before ? undefined : 'older-cursor', total:160,
      items:before ? [{id:'earlier-window',role:'assistant',text:'来自上一页的历史记录'}]
        : checkpoint ? [] : [{id:'latest-window',role:'assistant',text:'最近的路由记录'}],
    }});
  });
  await page.goto('/#/router');
  await page.getByLabel('访问令牌',{exact:true}).fill(FIXTURE_TOKEN);
  await page.getByRole('button',{name:'连接工作空间',exact:true}).click();
  await expect(page.getByText('最近的路由记录',{exact:true})).toBeVisible();
  const older = page.getByRole('button',{name:'加载更早记录',exact:true});
  await expect(older).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(() => reads.length).toBeGreaterThan(1);
  expect(reads).toEqual(reads.map(() => ({limit:'30',before:null})));
  await older.click();
  await expect(page.getByText('来自上一页的历史记录',{exact:true})).toBeVisible();
  await expect(page.getByText('最近的路由记录',{exact:true})).toBeVisible();
  expect(reads.filter(read => read.before)).toEqual([{limit:'30',before:'older-cursor'}]);
});

for (const viewport of [
  {width: 1440, height: 900, theme: 'light'},
  {width: 390, height: 844, theme: 'dark'},
]) test(`Router centers the first commit state and keeps authorized history: ${viewport.theme}`, async ({page}, testInfo) => {
  await page.setViewportSize({width: viewport.width, height: viewport.height});
  await page.emulateMedia({reducedMotion: 'reduce'});
  await page.addInitScript(theme => localStorage.setItem('night-theme', theme), viewport.theme);
  let phase: 'commit' | 'ready' = 'commit';
  await page.route('**/api/router/session?*', route => route.fulfill({json: phase === 'commit'
    ? {status:'pending', reason:'SESSION_COMMIT_PENDING', items:[], total:0}
    : {status:'ready', scope:'global-router-transcript', revision:'router-commit-fixture',
       checkpoint:'router-commit-fixture', items:[{id:'ready-router', role:'assistant', text:'已提交的路由记录。'}], total:1}}));
  await page.goto('/#/router');
  await page.getByLabel('访问令牌',{exact:true}).fill(FIXTURE_TOKEN);
  await page.getByRole('button',{name:'连接工作空间',exact:true}).click();

  const records=page.getByRole('region',{name:'路由记录'});
  const waiting=records.getByRole('status').filter({hasText:'正在同步路由记录'});
  await expect(waiting).toHaveCount(1);
  await expect(waiting).toContainText('新记录写入后会自动显示。');
  await expect(records.getByText('还没有路由记录',{exact:true})).toHaveCount(0);
  await expect(page.getByRole('alert',{name:'读取状态汇总'})).toHaveCount(0);
  const [canvas,title] = await Promise.all([records.boundingBox(),waiting.getByText('正在同步路由记录').boundingBox()]);
  expect(canvas).not.toBeNull();expect(title).not.toBeNull();
  expect(Math.abs(title!.x+title!.width/2-(canvas!.x+canvas!.width/2))).toBeLessThan(2);
  expect(Math.abs(title!.y+title!.height/2-(canvas!.y+canvas!.height/2))).toBeLessThan(40);
  await expect(waiting.locator('.board-spinner')).toHaveCSS('animation-name','none');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.screenshot({path:testInfo.outputPath('router-commit-waiting.png')});

  phase='ready';
  const history=records.getByText('已提交的路由记录。',{exact:true});
  await expect(history).toBeVisible();
  await expect(waiting).toHaveCount(0);
  const recordsBefore=await records.boundingBox();
  const historyBefore=await history.boundingBox();
  phase='commit';
  await page.evaluate(()=>window.dispatchEvent(new Event('online')));
  const syncing=page.getByRole('region',{name:'Router',exact:true}).getByRole('status').filter({hasText:'同步中'});
  await expect(syncing).toBeVisible();
  await expect(syncing.locator('.board-spinner')).toHaveCSS('animation-name','none');
  await expect(records.getByText('当前显示上次已提交记录',{exact:false})).toHaveCount(0);
  await expect(history).toBeVisible();
  await expect(waiting).toHaveCount(0);
  expect(await records.boundingBox()).toEqual(recordsBefore);
  expect(await history.boundingBox()).toEqual(historyBefore);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.screenshot({path:testInfo.outputPath('router-commit-with-history.png')});
  phase='ready';
  await page.evaluate(()=>window.dispatchEvent(new Event('online')));
  await expect(syncing).toHaveCount(0);
  expect(await history.boundingBox()).toEqual(historyBefore);
});


test('Router resumes automatic history reads after three temporary failures',async({page})=>{
  await page.clock.install();
  let calls=0,available=false;
  await page.route('**/api/router/session?*', route=>{
    const q=new URL(route.request().url()).searchParams;
    if(q.has('events'))return route.abort();
    calls++;
    return available?route.fulfill({json:{status:'ready',scope:'global-router-transcript',revision:'recovered',
      checkpoint:'recovered',items:[{id:'recovered',role:'assistant',text:'Router recovered after the outage.'}],total:1}})
      :route.fulfill({status:503,json:{error:'WEB_STOPPING'}});
  });
  await page.goto('/#/router');
  await page.getByLabel('访问令牌',{exact:true}).fill(FIXTURE_TOKEN);
  await page.getByRole('button',{name:'连接工作空间',exact:true}).click();
  await expect.poll(()=>calls).toBeGreaterThanOrEqual(1);
  for(let i=0;i<12&&calls<3;i++){
    await page.clock.runFor(2_500);
    await new Promise(resolve=>setTimeout(resolve,75));
  }
  expect(calls).toBeGreaterThanOrEqual(3);
  available=true;
  for(let i=0;i<12&&calls<4;i++){
    await page.clock.runFor(2_500);
    await new Promise(resolve=>setTimeout(resolve,75));
  }
  await expect(page.getByText('Router recovered after the outage.',{exact:true})).toBeVisible();
});
