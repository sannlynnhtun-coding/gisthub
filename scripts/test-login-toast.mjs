import assert from 'node:assert/strict';

export async function checkLoginToast({evaluate, send, sessionId, waitFor}) {
  await waitFor(`!!document.querySelector('.neo-login-screen form')`, 'login form', 60000);
  for (const width of [375, 1074, 1440]) {
    await send('Emulation.setDeviceMetricsOverride', {width, height:900, deviceScaleFactor:1, mobile:width < 600}, sessionId);
    const fields=await evaluate(`Array.from(document.querySelectorAll('.login-input'),e=>{const input=e.querySelector('input'),icon=e.querySelector('svg'),r=input.getBoundingClientRect(),s=getComputedStyle(input);return {id:input.id,label:!!document.querySelector('label[for="'+input.id+'"]'),gap:r.left+parseFloat(s.paddingLeft)-icon.getBoundingClientRect().right,font:s.fontFamily,width:r.width};})`);
    assert.equal(fields.length,2);
    for(const field of fields){assert.equal(field.label,true);assert.ok(field.gap>=8,'icon must not overlap input text');assert.ok(field.width>200);}
    assert.match(fields[1].font,/JetBrains Mono/);
    assert.equal(await evaluate(`document.documentElement.scrollWidth>innerWidth+1`),false);
    await evaluate(`document.querySelector('[popovertarget="github-token-help"]').click()`);
    await waitFor(`document.querySelector('#github-token-help').matches(':popover-open')`, 'GitHub token instructions');
    const help = await evaluate(`(() => {
      const panel = document.querySelector('#github-token-help');
      const rect = panel.getBoundingClientRect();
      return { left: rect.left, right: rect.right, steps: panel.querySelectorAll('li').length,
        link: panel.querySelector('a').href, text: panel.textContent };
    })()`);
    assert.ok(help.left >= 0 && help.right <= width);
    assert.equal(help.steps, 4);
    assert.equal(help.link, 'https://github.com/settings/tokens/new');
    assert.match(help.text, /gist\s+scope/);
    assert.equal(await evaluate(`!!document.querySelector('.neo-login-screen [role="alert"]')`), false, 'help does not submit the form');
    if (width === 375) {
      await send('Input.dispatchKeyEvent', {type:'keyDown', key:'Escape', code:'Escape', windowsVirtualKeyCode:27}, sessionId);
      await send('Input.dispatchKeyEvent', {type:'keyUp', key:'Escape', code:'Escape', windowsVirtualKeyCode:27}, sessionId);
    } else {
      await evaluate(`document.querySelector('[aria-label="Close token instructions"]').click()`);
    }
    await waitFor(`!document.querySelector('#github-token-help').matches(':popover-open')`, 'closed GitHub token instructions');
    const before = await evaluate(`document.querySelector('form').getBoundingClientRect().x`);
    await evaluate(`document.querySelector('form').requestSubmit()`);
    await waitFor(`!!document.querySelector('.neo-login-screen [role="alert"]')`, 'validation toast');
    const toast = await evaluate(`(() => {
      const element = document.querySelector('.neo-login-screen [role="alert"]');
      const rect = element.getBoundingClientRect();
      return {position:getComputedStyle(element).position, top:rect.top, left:rect.left, right:rect.right,
        z:Number(getComputedStyle(element).zIndex), text:element.textContent};
    })()`);
    assert.equal(toast.position, 'fixed');
    assert.ok(toast.top >= 0 && toast.top < 40 && toast.right <= width);
    assert.ok(Math.abs(toast.left + toast.right - width) <= 1, 'toast is centered in the viewport');
    assert.ok(toast.z >= 50);
    assert.ok(toast.text.includes('Please fill in all fields.'));
    assert.equal(await evaluate(`document.querySelector('form').getBoundingClientRect().x`), before, 'toast does not shift the form');
    await evaluate(`document.querySelector('[aria-label="Dismiss error"]').click()`);
    await waitFor(`!document.querySelector('.neo-login-screen [role="alert"]')`, 'manual dismissal');
  }
  await evaluate(`document.querySelector('form').requestSubmit()`);
  await waitFor(`!!document.querySelector('.neo-login-screen [role="alert"]')`, 'new toast');
  await waitFor(`!document.querySelector('.neo-login-screen [role="alert"]')`, 'automatic dismissal', 15000);
  await send('Emulation.clearDeviceMetricsOverride', {}, sessionId);
  console.log('PASS: fixed login toast, desktop/mobile placement, stable form, manual and automatic dismissal.');
}
