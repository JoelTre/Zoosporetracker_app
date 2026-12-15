// Accumulate sampled video blocks on a worker-owned canvas.
let width,height,sourceWidth,minX,minY,minScale,sums,counts,canvas,ctx;
const timings={drawRead:0,accumulate:0,finalize:0};
self.onmessage=event=>{
  const {id,type}=event.data;
  try {
    if(type==='init') {
      ({width,height,sourceWidth,minX,minY,minScale}=event.data);
      canvas=new OffscreenCanvas(width,height);ctx=canvas.getContext('2d',{willReadFrequently:true});
      if(!ctx)throw new Error('Worker canvas unavailable');
      sums=new Float32Array(width*height*3);counts=new Uint32Array(width*height);
      self.postMessage({id});return;
    }
    if(type==='frame') {
      const {bitmap,blocks}=event.data;
      try {
        for(const block of blocks) {
          const x=(block.x-minX)/minScale,y=(block.y+block.top*block.scale-minY)/minScale,w=sourceWidth*block.scale/minScale,h=(block.bottom-block.top)*block.scale/minScale;
          const left=Math.max(0,Math.floor(x)),top=Math.max(0,Math.floor(y)),right=Math.min(width,Math.ceil(x+w)),bottom=Math.min(height,Math.ceil(y+h));
          if(right<=left || bottom<=top)continue;
          let now=performance.now();
          ctx.clearRect(left,top,right-left,bottom-top);ctx.drawImage(bitmap,0,block.top,sourceWidth,block.bottom-block.top,x,y,w,h);
          const pixels=ctx.getImageData(left,top,right-left,bottom-top).data;
          timings.drawRead+=performance.now()-now;now=performance.now();
          for(let yy=top;yy<bottom;yy++)for(let xx=left;xx<right;xx++) {
            const j=((yy-top)*(right-left)+xx-left)*4;if(!pixels[j+3])continue;
            const k=yy*width+xx;counts[k]++;sums[k*3]+=pixels[j];sums[k*3+1]+=pixels[j+1];sums[k*3+2]+=pixels[j+2];
          }
          timings.accumulate+=performance.now()-now;
        }
      } finally {bitmap.close();}
      self.postMessage({id});return;
    }
    if(type==='finish') {
      const now=performance.now(),pixels=new Uint8ClampedArray(width*height*4);
      for(let i=0;i<counts.length;i++)if(counts[i]){pixels[i*4]=sums[i*3]/counts[i];pixels[i*4+1]=sums[i*3+1]/counts[i];pixels[i*4+2]=sums[i*3+2]/counts[i];pixels[i*4+3]=255;}
      timings.finalize=performance.now()-now;
      self.postMessage({id,pixels:pixels.buffer,timings},[pixels.buffer]);
    }
  } catch(error) {self.postMessage({id,error:error.message || String(error)});}
};
