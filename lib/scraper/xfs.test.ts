import assert from 'node:assert/strict';
import { extractXfsEmbed, isKnownDeadEmbed } from './direct';

// uqload / savefiles (XFileSharing): the embed is a click-to-play form; the
// player with the HLS source comes back from POST /dl.
async function main() {
  const original = globalThis.fetch;
  const m3u8 = 'https://e22.uqload.vc/hls2/02/06401/ffm9yhto84da_,l,n,.urlset/master.m3u8?t=tok&s=1&e=14400';
  let status = 200;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    assert.equal(url, 'https://uqload.vc/dl');
    assert.equal(init?.method, 'POST');
    assert.match(String(init?.body), /op=embed&file_code=ffm9yhto84da&auto=1/);
    return new Response(status === 200 ? `<script>jwplayer("vplayer").setup({sources:[{file:"${m3u8}"}],image:"x.jpg"});</script>` : 'File Not Found', { status });
  };
  try {
    assert.deepEqual(await extractXfsEmbed('https://uqload.vc/e/ffm9yhto84da'), { url: m3u8, type: 'hls' });
    assert.deepEqual(await extractXfsEmbed('https://uqload.vc/embed-ffm9yhto84da.html'), { url: m3u8, type: 'hls' });
    status = 404;
    assert.equal(await extractXfsEmbed('https://uqload.vc/e/ffm9yhto84da'), null);
    assert.ok(isKnownDeadEmbed('https://uqload.vc/e/ffm9yhto84da'), 'a 404 marks the upload dead');
    console.log('PASS XFileSharing /dl player resolves (uqload, savefiles) and dead uploads are remembered');
  } finally { globalThis.fetch = original; }
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
