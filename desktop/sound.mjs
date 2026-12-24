import { Input, ALL_FORMATS, CustomSource, AudioBufferSink } from './mediabunny/mediabunny.min.mjs'

const RATE=16000, MB=1024*1024
export function intervals(start,end){
  if(end-start<=180)return [[start,end]]
  const middle=(start+end)/2
  return [[start,start+60],[middle-30,middle+30],[end-60,end]]
}

// Keep encoded input in the encrypted library. Request only the blocks needed by the demuxer.
function source(a,call){
  return new CustomSource({
    getSize:()=>a.size,
    prefetchProfile:'network',
    async read(start,end){
      if(end-start>32*MB)throw Error('音频包过大')
      const data=new Uint8Array(end-start)
      for(let offset=start;offset<end;offset+=MB){
        const bytes=await call('assetRange',{id:a.id,start:offset,end:Math.min(end,offset+MB)})
        data.set(bytes,offset-start)
      }
      return data
    }
  })
}

function wav(samples){
  const out=new Uint8Array(44+samples.length*2),v=new DataView(out.buffer)
  const tag=(p,s)=>out.set(new TextEncoder().encode(s),p)
  tag(0,'RIFF');v.setUint32(4,out.length-8,true);tag(8,'WAVEfmt ')
  v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,1,true)
  v.setUint32(24,RATE,true);v.setUint32(28,RATE*2,true)
  v.setUint16(32,2,true);v.setUint16(34,16,true);tag(36,'data')
  v.setUint32(40,out.length-44,true)
  for(let i=0;i<samples.length;i++)v.setInt16(44+i*2,Math.round(Math.max(-1,Math.min(1,samples[i]))*32767),true)
  return out.toBase64()
}

async function extract(track){
  if(!await track.canDecode())throw Error('当前系统不支持此音频编码')
  const start=await track.getFirstTimestamp()
  const end=await track.getDurationFromMetadata()??await track.computeDuration()
  if(!Number.isFinite(end)||end<=start)throw Error('无法读取音频时长')
  const sink=new AudioBufferSink(track),ranges=intervals(start,end)
  const pcm=new Float32Array(Math.ceil(180*RATE)+3)
  let offset=0
  for(const [from,to] of ranges){
    const size=Math.ceil((to-from)*RATE)
    let copied=0
    for await(const {buffer,timestamp} of sink.buffers(from,to)){
      const channels=Array.from({length:buffer.numberOfChannels},(_,i)=>buffer.getChannelData(i))
      const begin=Math.max(0,Math.round((timestamp-from)*RATE))
      const stop=Math.min(size,Math.round((timestamp+buffer.duration-from)*RATE))
      for(let i=begin;i<stop;i++){
        const x=((from-timestamp)+i/RATE)*buffer.sampleRate
        const lo=Math.max(0,Math.floor(x)),hi=Math.min(buffer.length,Math.max(lo+1,Math.floor(x+buffer.sampleRate/RATE)))
        if(lo>=hi)continue
        let value=0
        for(const channel of channels)for(let j=lo;j<hi;j++)value+=channel[j]
        pcm[offset+i]=value/(channels.length*(hi-lo))
        copied++
      }
    }
    if(!copied)throw Error('音轨没有可解码的数据')
    offset+=size
  }
  return {content:wav(pcm.subarray(0,offset)),ranges:ranges.map(r=>r.map(x=>+(x-start).toFixed(3))),partial:ranges.length>1}
}

export async function readSound(a,call){
  const input=new Input({source:source(a,call),formats:ALL_FORMATS})
  try{
    if(a.mute&&a.mime.startsWith('video/'))return {video:true}
    const video=!!await input.getPrimaryVideoTrack()
    const track=await input.getPrimaryAudioTrack()
    if(!track&&!video)throw Error('未找到可用音轨')
    if(!video&&a.size>100*MB)throw Error('音频上限为 100 MB')
    return {video,audio:track?await extract(track):null}
  }catch(e){
    throw Error(a.name+' · '+e.message+'。请尝试 WAV 或 MP3 格式'+(a.mime.startsWith('video/')?'，或点击「含声音」切换为仅画面':''))
  }finally{input.dispose()}
}
