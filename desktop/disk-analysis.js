'use strict'
;(() => {
  const callDisk = data => window.desk ? window.desk.call('diskAnalysis',data) : call('diskAnalysis',data)
  const fmt = new Intl.NumberFormat('zh-CN')
  const bytes = n => {
    const k = n ? Math.min(5,Math.floor(Math.log2(n)/10)) : 0
    return (n/1024**k).toLocaleString('zh-CN',{maximumFractionDigits:2})+' '+['B','KiB','MiB','GiB','TiB','PiB'][k]
  }
  const date = time => new Date(time).toLocaleString('zh-CN',{hour12:false,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'})
  const icon = name => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg','svg')
    const p = document.createElementNS(svg.namespaceURI,'path')
    const marks = {
      drive:'M5 4h14l3 10v4a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-4L5 4Zm-3 10h20M6 17h.1m3.9 0h.1',
      folder:'M2 7V5a1 1 0 0 1 1-1h6l3 3h9a1 1 0 0 1 1 1v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7Z',
      file:'M5 3h9l5 5v13H5V3Zm9 0v6h5m-11 4h8m-8 4h6',
      arrow:'m9 6 6 6-6 6', close:'m6 6 12 12M6 18 18 6',
      up:'m5 11 7-7 7 7m-7-7v16', search:'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0ZM16 16l5 5'
    }
    p.setAttribute('d',marks[name])
    svg.setAttribute('aria-hidden','true')
    svg.setAttribute('viewBox','0 0 24 24')
    svg.append(p)
    return svg
  }
  const element = (type,txt,cls) => {
    const e=document.createElement(type)
    if (txt !== undefined) e.textContent=txt
    if (cls) e.className=cls
    return e
  }
  function button(label, action, cls) {
    const b=element('button',label,cls)
    b.type='button'
    b.addEventListener('click',action)
    return b
  }
  function tiles(items,x,y,w,h,render) {
    if (!items.length || !w || !h) return
    if (items.length===1) return render(items[0],x,y,w,h)
    const total=items.reduce((s,i)=>s+i.weight,0)
    let mid=1,part=items[0].weight
    while (mid<items.length-1 && Math.abs(part+items[mid].weight-total/2)<Math.abs(part-total/2)) {
      part+=items[mid++].weight
    }
    const width=w>=h, cut=(width?w:h)*part/total
    tiles(items.slice(0,mid),x,y,width?cut:w,width?h:cut,render)
    tiles(items.slice(mid),width?x+cut:x,width?y:y+cut,width?w-cut:w,width?h:h-cut,render)
  }
  function openPanel(trigger) {
    if (document.getElementById('diskAnalysis')) return
    const panel=element('dialog')
    panel.id='diskAnalysis'
    panel.setAttribute('aria-labelledby','diskTitle')
    panel.innerHTML=`
      <div class="da-head">
        <h2 id="diskTitle">磁盘分析</h2>
        <button type="button" class="da-import">导入 CSV</button>
        <button type="button" class="da-scan" disabled>扫描目录</button>
        <button type="button" class="da-exit" aria-label="关闭磁盘分析" autofocus></button>
      </div>
      <div class="da-body">
        <div class="da-initial">
          <div class="da-intro"><strong>查看空间用在哪里</strong>
          <p>选择本机磁盘或文件夹，按占用大小逐层查看。也可以导入 WinDirStat 导出的单个磁盘或目录 CSV。</p></div>
          <div class="da-history" hidden><h3>本机快照</h3><div class="da-saved"></div></div>
        </div>
        <div class="da-working" hidden><progress aria-label="扫描进度"></progress><button type="button">停止</button></div>
        <div class="da-alert" role="status" aria-live="polite"></div>
        <div class="da-data" hidden>
          <div class="da-summary">
            <button type="button" class="da-up" aria-label="返回上一级"></button>
            <div class="da-nav" aria-label="当前位置"></div>
            <select aria-label="统计口径"><option value="allocated">占用空间</option><option value="size">文件大小</option></select>
          </div>
          <div class="da-stats"><strong></strong><span></span><time></time></div>
          <div class="da-plot" role="group" aria-label="当前目录的空间分布"></div>
          <div class="da-meta"><span></span><label><input aria-label="筛选当前目录" type="search" maxlength="128" autocomplete="off" placeholder="筛选当前目录"></label></div>
          <div class="da-list" role="group" aria-label="当前目录明细"></div>
          <div class="da-pager" hidden><button type="button">上一页</button><span></span><button type="button">下一页</button></div>
        </div>
      </div>
      <div class="da-footer"><span>仅在本机读取，不上传文件或路径。扫描结束后自动清理临时报告。</span><button type="button" hidden>返回首页</button></div>`
    const el=s=>panel.querySelector(s)
    const body=el('.da-body'), alert=el('.da-alert'), working=el('.da-working'), initial=el('.da-initial')
    const data=el('.da-data'), list=el('.da-list'), plot=el('.da-plot'), nav=el('.da-nav')
    const up=el('.da-up'), scan=el('.da-scan'), csv=el('.da-import'), home=el('.da-footer button')
    const search=el('input'), mode=el('select'), progress=el('progress')
    up.append(icon('up'))
    el('.da-exit').append(icon('close'))
    el('h2').prepend(icon('drive'))
    el('.da-meta label').prepend(icon('search'))
    el('.da-exit').onclick=()=>panel.close()
    let serial=0, key, timer, debounce, summary, current, canScan=false, busy=false, closed=false, queryNo=0
    const release=token=>token && callDisk({op:'stop',key:token}).catch(()=>{})
    const status=message=>{alert.textContent=message}
    function busyState(value) {
      busy=value
      csv.disabled=value; scan.disabled=value||!canScan
      panel.setAttribute('aria-busy',String(value))
    }
    function reset() {
      serial++; queryNo++
      clearTimeout(timer);clearTimeout(debounce)
      release(key); key=undefined; summary=null; current=null
      busyState(false)
      data.hidden=true; working.hidden=true; home.hidden=true; initial.hidden=false
      search.value=''; mode.value='allocated'
      plot.replaceChildren();list.replaceChildren()
      status(canScan?'':'无法使用本机扫描工具，仍可导入 WinDirStat 报告。')
      body.scrollTop=0
    }
    function dismiss() {
      if (closed) return
      closed=true
      resize.disconnect()
      reset()
      panel.remove()
      if (trigger.isConnected) trigger.focus({preventScroll:true})
    }
    function error(e) {
      reset()
      status(String(e?.message||e||'无法读取该目录。').replace(/^Error invoking remote method .*?Error:\s*/,''))
    }
    function pick(item) {
      if (item.id>=0) return navigate(item.id)
      const path=current.path.replace(/\\$/,'')+'\\'+item.name
      const out=element('input')
      out.value=path;out.readOnly=true;out.setAttribute('aria-label','文件路径')
      const done=button('收起',()=>{status('');search.focus({preventScroll:true})})
      alert.replaceChildren(out,done)
      out.focus({preventScroll:true});out.select()
      body.scrollTop=0
    }
    function drawMap() {
      if (!current || data.hidden) return
      const {width:w,height:h}=plot.getBoundingClientRect()
      plot.replaceChildren()
      const m=current.mode, total=current[m]
      if (!total || !current.items.length) {plot.hidden=true;return}
      plot.hidden=false
      if (!w||!h) return
      const page=current.items.slice(0,10).filter(i=>i[m]>0 && i[m]/total>=.012)
      const blocks=page.map((item,i)=>({item,i,weight:item[m]}))
      const rest=total-blocks.reduce((s,b)=>s+b.weight,0)
      if (rest>0) blocks.push({weight:rest})
      tiles(blocks,0,0,w,h,({item,i,weight},x,y,width,height)=>{
        const name=item?.name||'其余空间'
        const title=name+' · '+bytes(weight)
        const tile=item ? button('',()=>pick(item),'da-tile') : element('div','','da-tile da-rest')
        tile.setAttribute('aria-label',title)
        if (item) tile.dataset.tint=i%6
        Object.assign(tile.style,{left:x+'px',top:y+'px',width:width+'px',height:height+'px'})
        if (width>55 && height>27) tile.append(element('b',name))
        if (width>78 && height>49) tile.append(element('span',bytes(weight)))
        plot.append(tile)
      })
    }
    function render(r) {
      current=r
      const total=r[r.mode]
      const last=r.trail.length-1
      up.disabled=!r.id
      up.onclick=()=>navigate(r.trail[last-1].id)
      nav.replaceChildren()
      r.trail.forEach((n,i)=>{
        if(i)nav.append(icon('arrow'))
        const b=button(n.name,()=>navigate(n.id))
        if(i===last)b.setAttribute('aria-current','location')
        nav.append(b)
      })
      el('.da-stats strong').textContent=bytes(total)
      el('.da-stats span').textContent=fmt.format(r.files)+' 个文件 · '+fmt.format(r.folders)+' 个文件夹'
      el('.da-stats time').textContent='快照 '+date(summary.when)
      el('.da-meta span').textContent='当前层 '+fmt.format(r.count)+' 项'+(search.value.trim()?' · 匹配 '+fmt.format(r.matched)+' 项':'')
      list.replaceChildren()
      r.items.forEach((item,i)=>{
        const b=button('',()=>pick(item),'da-item')
        const pct=total?item[r.mode]*100/total:0
        const label=element('span',item.name,'da-name')
        label.prepend(icon(item.id>=0?'folder':'file'))
        const p=element('progress')
        p.max=100;p.value=Math.min(pct,100)
        p.dataset.tint=i%6;p.setAttribute('aria-hidden','true')
        b.append(label,p,element('span',pct>0&&pct<.1?'<0.1%':pct.toFixed(1)+'%'),element('strong',bytes(item[r.mode])))
        if (item.id>=0) b.append(icon('arrow'))
        list.append(b)
      })
      if(!r.items.length)list.append(element('div',r.count?'当前目录没有匹配项。':'该目录为空。','da-empty'))
      const pager=el('.da-pager')
      pager.hidden=r.matched<=r.limit
      el('.da-pager span').textContent=(r.offset+1)+'–'+(r.offset+r.items.length)+' / '+r.matched
      pager.firstElementChild.disabled=!r.offset
      pager.lastElementChild.disabled=r.offset+r.items.length>=r.matched
      pager.firstElementChild.onclick=()=>show(r.id,r.offset-r.limit)
      pager.lastElementChild.onclick=()=>show(r.id,r.offset+r.limit)
      working.hidden=true; data.hidden=false; home.hidden=false
      nav.scrollLeft=nav.scrollWidth
      drawMap()
    }
    async function show(id,offset=0) {
      const n=++queryNo
      clearTimeout(debounce)
      status('')
      try {
        const result=await callDisk({op:'view',key,id,offset,mode:mode.value,filter:search.value})
        if(n!==queryNo || closed) return
        render(result)
        list.scrollTop=0
        if(document.activeElement!==search) body.scrollTop=0
      }catch(e){if(n===queryNo&&!closed)error(e)}
    }
    function navigate(id) { search.value=''; show(id) }
    async function poll(n) {
      try {
        const st=await callDisk({op:'status',key})
        if(n!==serial||closed)return
        if(st.phase==='error') return error(st.error)
        if(st.phase==='ready'){
          busyState(false);summary=st.summary
          return show(0)
        }
        if(st.phase==='index'){
          progress.max=100; progress.value=st.progress
          status('正在整理目录 · '+st.progress+'%')
        }
        timer=setTimeout(()=>poll(n),240)
      } catch(e){if(n===serial&&!closed)error(e)}
    }
    async function begin(kind,name) {
      if (busy||closed) return
      const n=++serial
      busyState(true)
      try {
        const result=await callDisk({op:'begin',kind,name})
        if (n!==serial||closed) return release(result.key)
        if (result.cancelled) {busyState(false);return}
        queryNo++; clearTimeout(debounce)
        key=result.key; search.value=''; mode.value='allocated'
        data.hidden=true; initial.hidden=true; home.hidden=true; working.hidden=false
        progress.removeAttribute('value')
        status(kind==='scan'?'WinDirStat 正在扫描本地目录…':'正在读取报告…')
        el('.da-working button').focus()
        poll(n)
      }catch(e){if(n===serial&&!closed)error(e)}
    }
    const resize=new ResizeObserver(drawMap)
    resize.observe(plot)
    el('.da-working button').onclick=reset
    home.onclick=reset
    mode.onchange=()=>current&&show(current.id)
    search.oninput=()=>{
      clearTimeout(debounce); queryNo++
      debounce=setTimeout(()=>current&&show(current.id),140)
    }
    csv.onclick=()=>begin('import')
    scan.onclick=()=>begin('scan')
    panel.addEventListener('close',dismiss,{once:true})
    panel.addEventListener('click',e=>e.stopPropagation())
    panel.addEventListener('keydown',e=>e.stopPropagation())
    document.body.append(panel)
    panel.showModal()
    callDisk({op:'list'}).then(res=>{
      if(closed)return
      canScan=res.engineAvailable
      scan.disabled=!canScan||busy
      if(!canScan&&!busy&&initial.hidden===false)status('未找到已验证的 WinDirStat。可以导入本地 CSV。')
      el('.da-history').hidden=!res.saved.length
      for(const s of res.saved){
        const b=button('',()=>begin('saved',s.name),'da-snapshot')
        b.append(icon('drive'),element('b',s.name.replace(/^WinDirStat-(\w)\.csv$/i,'$1 盘').replace(/\.csv$/i,'')),element('time',date(s.when)),icon('arrow'))
        el('.da-saved').append(b)
      }
    }).catch(e=>{if(!closed&&!busy)error(e)})
  }
  document.addEventListener('click',e=>{
    const b=e.target.closest?.('[data-disk-open]')
    if(!b)return
    e.preventDefault()
    e.stopImmediatePropagation()
    openPanel(b)
  },true)
})()
