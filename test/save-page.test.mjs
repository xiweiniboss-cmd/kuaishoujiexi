import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { page, response, limit, flush } from './helpers/save-fixture.mjs';

const html = readFileSync('index.html','utf8');
function setup(media) {
  const p = page(media);
  const c = p.context;
  const url = 'https://media.test/video';
  const get = key => {
    const node = p.get(key);
    node.addEventListener = (k,fn) => { node['on'+k] = fn; };
    node.classList = {add(){}, remove(){}};
    return node;
  };
  Object.assign(c, {$:get, toast(){}, url});

  c.current = {videos:[url],sizes:[2048]};
  runInNewContext(html.slice(html.indexOf('const BIG_DL'),html.indexOf('</script>',html.indexOf('const BIG_DL'))),c);
  p.download = () => get('btnDownload').click();
  p.trigger = get('btnDownload');
  p.status = get('progPct');

  return p;
}

test('original download button reuses the File even when clicked later',async()=>{
  const p = setup(response());
  await p.download();
  await flush();
  await p.click('share');
  p.click('close');
  p.tick(4000);
  await p.download();
  await flush();
  await p.click('share');
  assert.equal(p.requests.length,1);
  assert.equal(p.shared.length,2);
  assert.equal(p.shared[0],p.shared[1]);
  assert.match(p.trigger.next.textContent,/再次保存/);
});

test('without the common script a misleading estimate cannot bypass the cap',async()=>{
  for (const length of [null,limit+1]) {
    const media = response(length,[limit,1]);
    const p = setup(media);
    delete p.context.window.JxVideoSave;
    await p.download();
    await flush();
    assert.equal(p.links.length,1);
    assert.match(p.links[0],/^\/api\/dl\?/);
    assert.equal(media.state.cancels,1);
    assert.equal(media.state.reads,length ? 0 : 2);
    assert.equal(p.shared.length,0);
    p.tick(2000);
    assert.equal(p.timers.size,0);
  }
});

test('a truncated legacy response cannot complete or be shared',async()=>{
  const media = response(4096,[2048]);
  const p = setup(media);
  delete p.context.window.JxVideoSave;
  await p.download();
  await flush();
  assert.equal(media.state.releases,1);
  assert.doesNotMatch(p.status.textContent,/100%/);
  assert.equal(p.shared.length,0);
});

test('failure tries the next unique proxy, without reusing the first video metadata',async()=>{
  const p = setup(response(0,[],403));
  const next = 'https://v.kwaicdn.com/next.mp4';
  p.context.current.videos.push(p.context.current.videos[0],next);
  const original = p.context.fetch;
  p.context.fetch = async (url,options) => {
    const res = await original(url,options);
    return res || response();
  };
  await p.download();
  await flush();
  await p.click('share');
  assert.equal(p.shared[0].size,2048);
  assert.equal(p.requests.length,2);
  const url = new URL(p.requests[1].url,'https://site.test');
  assert.equal(url.pathname,'/api/dl');
  assert.equal(url.searchParams.get('url'),next);
});

test('image download preserves an image MIME and appropriate save text', async () => {
  for (const supplied of [null, 'application/octet-stream', 'image/webp']) {
    const media = response();
    if (supplied) media.headers.set('content-type', supplied);
    else media.headers.delete('content-type');
    const p = setup(media);
    p.context.downloadMedia(p.context.url, 'picture.jpg', p.context.url);
    await flush();
    assert.equal(p.get('btnSave').textContent, '保存图片');
    assert.equal(p.get('sheetOpenLink').textContent, '点此打开图片');
    await p.get('btnSave').click();
    assert.equal(p.shared[0].name, 'picture.jpg');
    assert.equal(p.shared[0].type, supplied === 'image/webp' ? supplied : 'image/jpeg');
  }
});

test('images without a reader or over the cap fall back to native download', async () => {
  for (const media of [{ ...response(), body: null }, { ...response(), body: {} },
                       response(limit + 1), response(null, [limit, 1])]) {
    const p = setup(media);
    p.context.downloadMedia(p.context.url, 'picture.jpg', p.context.url);
    await flush();
    assert.equal(p.links.length, 1);
    assert.match(p.links[0], /filename=picture.jpg/);
    assert.equal(p.shared.length, 0);
    p.tick(2000);
    assert.equal(p.timers.size, 0);
  }
});
