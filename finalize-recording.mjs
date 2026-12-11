import {Input, ALL_FORMATS, BlobSource, Output, WebMOutputFormat, StreamTarget, EncodedVideoPacketSource, EncodedPacketSink} from './mediabunny.mjs';

// Remux recorded packets without re-encoding, writing seekable WebM metadata.
export async function finalizeRecording(file, destination) {
  const input = new Input({formats:ALL_FORMATS, source:new BlobSource(file)});
  let output, completed=false;
  try {
    const tracks=await input.getTracks();
    if (tracks.length!==1 || tracks[0].type!=='video' || !['vp8','vp9','av1'].includes(tracks[0].codec)) {
      throw new Error('The recording has an unsupported track or codec.');
    }
    const track=tracks[0], config=await track.getDecoderConfig();
    if (!config) throw new Error('Could not read the recording codec configuration.');
    const sink=new WritableStream({
      write: chunk => destination.write({type:'write', position:chunk.position, data:chunk.data}),
      close: () => destination.close(),
      abort: reason => destination.abort(reason)
    });
    output=new Output({format:new WebMOutputFormat(),target:new StreamTarget(sink,{chunked:true})});
    const source=new EncodedVideoPacketSource(track.codec);
    output.addVideoTrack(source);
    await output.start();
    let count=0;
    for await (const packet of new EncodedPacketSink(track).packets()) {
      await source.add(packet, count++===0 ? {decoderConfig:config} : undefined);
    }
    if (!count) throw new Error('The recording has no video frames.');
    source.close();
    await output.finalize();
    completed=true;
  } finally {
    if (!completed) {
      if (output?.state==='started') try { await output.cancel(); } catch {}
      try { await destination.abort(); } catch {}
    }
    input.dispose();
  }
}
