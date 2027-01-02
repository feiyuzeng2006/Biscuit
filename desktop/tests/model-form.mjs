import assert from 'node:assert/strict';

// Exercise the real renderer; intercept send before entering any fake credential.
export async function checkModelForm(page) {
  const passed = await page.evaluate(async () => {
    const original = { send, models, savingModel };
    const sent = [];
    const passed = [];
    const check = (ok, name) => { if (!ok) throw new Error(name); passed.push(name); };
    const response = ticket => gotModelList({ ticket, ok: true, rows: [{ id: 'old-provider-model' }] });
    const mount = (name = '') => {
      const host = document.querySelector('[data-icard-key="models"] .icard__body') || streamEl;
      const form = modelForm(name, () => {
        form.modelForm.invalidate();
        form.remove();
      });
      host.replaceChildren(form);
      return form;
    };
    const button = (form, text) => [...form.querySelectorAll('button')].find(b => b.textContent === text);
    const type = (field, value) => { field.value = value; field.dispatchEvent(new Event('input', { bubbles: true })); };
    try {
      send = msg => { sent.push(msg); return true; };
      models = { trusted: true, rows: [] };
      let form = mount();
      let got = form.modelForm.got;
      type(got.base_url, 'https://api.openai.com/v1');
      type(got.key, 'test-only-openai-key');
      got.key.dispatchEvent(new Event('change', { bubbles: true }));
      check(sent.length === 0, 'entering/blurring key never sends a request');
      form.querySelector('[data-name="DeepSeek"]').click();
      check(got.key.value === '' && sent.length === 0, 'switching preset clears key without transmitting it');
      type(got.key, 'test-only-deepseek-key');
      button(form, '列出模型').click();
      const current = sent.at(-1);
      check(current.base_url === 'https://api.deepseek.com' && current.key === 'test-only-deepseek-key', 'explicit request uses current endpoint/key');
      response(current.ticket);
      check(!form.modelForm.picks.hidden, 'current response displays models');
      gotModelList({ticket:current.ticket, ok:true, rows:[
        {id:'vision-model', context:384000, max_tokens:16000, vision:true}, {id:'id-only'}]});
      form.modelForm.picks.querySelector('button').click();
      const vision = form.querySelector('input[type=checkbox]');
      check(got.limit.value === '384000' && got.max_tokens.value === '16000' && vision.checked,
        'catalog selection fills both limits and image support');
      type(got.max_tokens, '4096');
      type(got.model, 'id-only');
      check(got.limit.value === '' && got.max_tokens.value === '4096' && !vision.checked,
        'ID-only model drops inferred fields and retains manual override');
      type(got.model, 'vision-model');
      check(got.limit.value === '384000' && got.max_tokens.value === '4096' && vision.checked,
        'typing an exact catalog ID applies its capabilities');
      type(got.base_url, 'https://other.example/v1');
      response(current.ticket);
      check(got.key.value === '' && form.modelForm.picks.hidden && !form.modelForm.picks.textContent, 'URL change clears key and rejects old response');

      models = { rows: Array.from({ length: 9 }, (_, index) => ({
        name: `模型 ${index}`, model: `model-${index}`, has_key: true,
      })) };
      openModels(true);
      type(menu.box, '模型 1');
      const before = sent.length;
      menu.box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true }));
      check(modelsOpen() && sent.length === before, 'IME confirmation does not choose a model');
      check(menu.list.querySelector('#' + menu.box.getAttribute('aria-activedescendant'))?.getAttribute('role') === 'option',
        'active model selection resolves to an option');
      openModels(false);

      for (const change of ['kind', 'key', 'new-form', 'cancel', 'save', 'programmatic-url']) {
        form = mount(change === 'cancel' ? 'fixture' : ''); got = form.modelForm.got;
        type(got.base_url, 'https://example.test/v1');
        type(got.key, 'fake-key');
        got.model.value = 'model';
        button(form, '列出模型').click();
        const ticket = sent.at(-1).ticket;
        if (change === 'kind') {
          const kind = form.querySelector('select'); kind.value = 'anthropic'; kind.dispatchEvent(new Event('change'));
          check(got.key.value === '', 'provider type change clears key');
        } else if (change === 'key') type(got.key, 'fake-replacement');
        else if (change === 'new-form') form = mount();
        else if (change === 'cancel') { button(form, '取消').click(); form = mount(); }
        else if (change === 'save') button(form, '保存').click();
        else got.base_url.value = 'https://changed.example/v1';
        response(ticket);
        check(form.modelForm.picks.hidden && !form.modelForm.picks.textContent, `${change} rejects stale response`);
      }
      const pending = mount();
      const fields = pending.modelForm.got;
      type(fields.model, 'unsaved-model');
      type(fields.key, 'synthetic-unsaved-key');
      send = (message, onError) => {
        if (message.op === 'key') queueMicrotask(() => onError(new Error('fixture refused')));
        return true;
      };
      button(pending, '保存').click();
      await Promise.resolve();
      check(fields.model.value === 'unsaved-model' && fields.key.value === 'synthetic-unsaved-key'
        && !button(pending, '保存').disabled && pending.querySelector('[role="alert"]').textContent === 'fixture refused',
      'IPC failure preserves unsaved fields and restores the Save action');
      return passed;
    } finally {
      send = original.send; models = original.models; savingModel = original.savingModel;
      closeInlineCard('models', false);
    }
  });
  assert.equal(passed.length, 18);
  console.log(`PASS: ${passed.length} model form model setup checks`);
}
