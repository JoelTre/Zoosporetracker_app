let libraryFrameTimes = [];
async function indexLibraryFrames(file, version) {
  let input;
  $('#libraryFrameStatus').textContent = 'Reading frame timings…';
  try {
    const m = await import('./mediabunny.mjs');
    input = new m.Input({formats: m.ALL_FORMATS, source: new m.BlobSource(file)});
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error('No video track found.');
    const sink = new m.EncodedPacketSink(track), times = [];
    for await (const packet of sink.packets(undefined, undefined, {metadataOnly: true})) {
      if (version !== libraryLoadVersion) return;
      if (Number.isFinite(packet.timestamp) && packet.timestamp >= 0) times.push(packet.timestamp);
    }
    if (version !== libraryLoadVersion) return;
    times.sort((a, b) => a - b);
    libraryFrameTimes = times.filter((time, i) => !i || time > times[i - 1]);
    if (!libraryFrameTimes.length) throw new Error('No frame timings found.');
    $('#libraryPrevFrame').disabled = $('#libraryNextFrame').disabled = false;
    $('#libraryFrameStatus').textContent = '';
  } catch (error) {
    if (version === libraryLoadVersion) $('#libraryFrameStatus').textContent = 'Frame stepping unavailable: ' + error.message;
  } finally { input?.dispose(); }
}
function stepLibraryFrame(direction) {
  const video = $('#libraryVideo'), times = libraryFrameTimes;
  if (!times.length) return;
  video.pause();
  // Find the frame containing the current time, allowing for seek rounding.
  let lo = 0, hi = times.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (times[mid] <= video.currentTime + 0.00001) lo = mid + 1; else hi = mid; }
  const index = Math.max(0, Math.min(times.length - 1, Math.max(0, lo - 1) + direction));
  video.currentTime = times[index] + Math.min(0.0001, index + 1 < times.length ? (times[index + 1] - times[index]) / 2 : 0.0001);
}
$('#libraryPrevFrame').onclick = () => stepLibraryFrame(-1);
$('#libraryNextFrame').onclick = () => stepLibraryFrame(1);
$('#librarySpeed').onchange = () => { $('#libraryVideo').playbackRate = Number($('#librarySpeed').value); };
