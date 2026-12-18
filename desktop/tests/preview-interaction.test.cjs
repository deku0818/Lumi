const fs = require('node:fs/promises')
const path = require('node:path')
const RESULT = 'PREVIEW_INTERACTION:'

async function browserFixture() {
  const { app, BrowserWindow, protocol } = require('electron')
  const directory = process.argv[2], root = path.resolve(__dirname, '..')
  app.setPath('userData', directory)
  protocol.registerSchemesAsPrivileged([{ scheme: 'lumi-file', privileges: { standard: true, secure: true, supportFetchAPI: true } }])
  await app.whenReady()
  const dimensions = { portrait: [100, 4000], wide: [4000, 100], square: [4000, 4000] }
  protocol.handle('lumi-file', request => {
    const name = path.basename(new URL(request.url).pathname).split('.')[0]
    if (name === 'page') return new Response('<!doctype html><body style="margin:0;height:100vh">Interactive HTML</body>', { headers: { 'Content-Type': 'text/html' } })
    const [width, height] = dimensions[name]
    return new Response(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="gold"/></svg>`, { headers: { 'Content-Type': 'image/svg+xml' } })
  })
  const { build } = await import('vite')
  const tailwind = (await import('@tailwindcss/vite')).default
  await build({ configFile: false, root, plugins: [tailwind()], logLevel: 'silent', build: {
    outDir: path.join(directory, 'css'), emptyOutDir: false,
    rollupOptions: { input: path.join(root, 'src/index.css'), output: { assetFileNames: 'lumi.css' } },
  } })
  const { outputFiles } = await require('esbuild').build({
    stdin: { resolveDir: root, loader: 'tsx', contents: `
      import {useReducer,useRef,useState} from 'react'; import {createRoot} from 'react-dom/client';
      import {PreviewWindow} from './src/components/PreviewWindow';
      import {ToolDock,useToolDock} from './src/components/ToolDock';
      import {ChatSegment} from './src/components/chat/ChatContent';
      import {previewReducer,emptyPreviewState} from './src/lib/previewState';
      import {WorkspaceWindow,WORKSPACE_SNAP_WIDTH,useCompactWorkspace} from './src/components/WorkspaceWindow';
      import {useResizableWidth} from './src/components/ResizeHandle';
      window.pageState='missing';
      window.lumi={
        pathExists:async path=>path!=='/page.html'||window.pageState!=='missing',
        readPreviewBytes:async(path,limit)=>{
          if(path==='/.python-version')return new TextEncoder().encode('3.12').buffer;
          if(path==='/.DS_Store')return new Uint8Array([0,0,0,1,66,117,100,49]).buffer;
          if(window.pageState==='unreadable')throw Error('EACCES');
          return new TextEncoder().encode(Array.from({length:320},(_,i)=>'Interactive HTML '+(i+1)).join('\\n')).slice(0,limit).buffer
        },
      };
      const files=['page','portrait','wide','square'].map(name=>({path:'/'+name+(name==='page'?'.html':'.svg'),kind:name==='page'?'file':'image'}));
      const dotfiles=['.python-version','.DS_Store'].map(name=>({name,path:'/'+name,kind:'file'}));
      const searchFiles=['paper.txt','papers/paper2.txt'].map(relative_path=>({name:relative_path.split('/').pop(),path:'/physical-root/'+relative_path,relative_path,kind:'text'}));
      window.indexRevision='v1';
      const firstIndex=new Promise(resolve=>window.finishIndex=resolve);
      window.searchCalls=[];
      const projectGateway={
        async projectFileIndexVersion(){
          await firstIndex;
          window.seenIndex=window.indexRevision;
          if(window.indexRevision==='v3')throw Error('Index check interrupted');
          return {version:window.indexRevision}
        },
        state:'open',
        listProjectFiles:async path=>{
          if(path!=='/')return {path,dirs:[],files:[]};
          const files=window.indexRevision==='v1'?[...dotfiles,{name:'draft.txt',path:'/draft.txt'}]:dotfiles;
          return {path,dirs:[{name:'docs',path:'/docs'},{name:'papers',path:'/papers'}],files}
        },
        async searchProjectFiles(query,after){
          window.searchCalls.push(query);
          if(query==='paper2'){
            await new Promise(resolve=>window.finishNarrow=resolve);
            return {files:[{name:'paper2',path:'/paper2',relative_path:'paper2'},searchFiles[1]],next_cursor:null}
          }
          if(query==='empty'&&window.indexRevision==='v2')await new Promise(resolve=>window.finishEmpty=resolve);
          if(query==='draft.')await new Promise(resolve=>window.finishDraft=resolve);
          if(query==='longlookup'&&window.searchCalls.filter(q=>q===query).length===1)await new Promise(resolve=>window.finishLong=resolve);
          if(query==='unknown'){await new Promise(resolve=>window.finishUnknown=resolve);return {files:[],next_cursor:null}}
          if(query==='paper'&&window.indexRevision==='v2')return {files:searchFiles.slice(0,1),next_cursor:null};
          if(query==='slow'){await new Promise(resolve=>window.finishSlow=resolve);return {files:[],next_cursor:null}}
          if(query==='page')return after?{files:searchFiles.slice(1),next_cursor:null}:{files:searchFiles.slice(0,1),next_cursor:searchFiles[0].relative_path}
          return {files:searchFiles.filter(f=>f.relative_path.includes(query)),next_cursor:null}
        },
      };
      const segment={kind:'item',item:{id:1,kind:'assistant',text:'[定位](/page.html:187) [后续](page.html:196) [审查](/contracts/active_amendments.py:215) [构建](Makefile:12) [容器](Dockerfile:15)',streaming:false}};
      function Fixture(){
        const [preview,dispatch]=useReducer(previewReducer,emptyPreviewState);
        const [open,setOpen]=useState(true);
        const colsRef=useRef(null),compact=useCompactWorkspace(colsRef);
        const width=useResizableWidth('preview-test-width',440,WORKSPACE_SNAP_WIDTH),dock=useToolDock();
        const full=open && (dock.fullscreen || compact);
        const openFile=file=>{dispatch({type:'open',owner:'test',file});setOpen(true)};
        Object.assign(window,{__fixture:{choose:name=>openFile(files.find(file=>file.path.startsWith('/'+name+'.'))),show:setOpen,focus:dock.fullscreen}});
        return <div style={{height:'100vh',display:'flex',paddingLeft:140}}>
          <div ref={colsRef} className="session-columns" data-fullscreen={full || undefined}>
          <main style={{flex:1,minWidth:0}}><ChatSegment segment={segment} workspaceDir='/' onOpenFile={openFile}/><button id="rail-toggle" onClick={()=>setOpen(!open)}>Toggle</button></main>
          <WorkspaceWindow {...width} open={open} fullscreen={full} onCollapse={()=>setOpen(false)} onFullscreen={()=>dock.setFocus('workspace')}><ToolDock dock={dock} open={open} autoFullscreen={compact} onCollapse={()=>setOpen(false)} activityCount={0}>{{files:
            <PreviewWindow files={preview.files} activePath={preview.activePath} remote={false} projectRoot='/' projectGateway={projectGateway} visible={open}
              onOpen={openFile} onSelect={path=>dispatch({type:'select',path})} onCloseTab={path=>dispatch({type:'close',path})}/>,
            term:null,ports:null,agent:null,activity:null}}</ToolDock></WorkspaceWindow></div></div>}
      createRoot(document.getElementById('root')).render(<Fixture/>);` },
    bundle: true, write: false, format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{ name: 'test-translation', setup(build) {
      build.onLoad({ filter: /i18n\.ts$/ }, () => ({ contents: 'export const useI18n=()=>({t:key=>key})', loader: 'ts' }))
    } }],
  })
  const entry = path.join(directory, 'index.html'), css = await fs.readFile(path.join(directory, 'css/lumi.css'), 'utf8')
  await fs.writeFile(entry, `<meta charset="utf-8"><style>${css}</style><div id="root"></div>`)
  // Xvfb still needs a visible window for Chromium to deliver resize observations during a drag.
  const win = new BrowserWindow({ width: 1000, height: 700, webPreferences: { contextIsolation: true, sandbox: true } })
  const run = async code => {
    try {
      return await win.webContents.executeJavaScript(code)
    } catch (error) {
      throw new Error('Renderer check failed: ' + code, { cause: error })
    }
  }
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
  const wait = async (code, timeout = 3000) => {
    const deadline = Date.now() + timeout
    do {
      if (await run(code)) return
      await pause(30)
    } while (Date.now() < deadline)
    throw Error('Timed out: ' + code)
  }
  await win.loadFile(entry)
  await run(outputFiles[0].text)
  await wait('!!document.querySelector(".file-preview-empty") && !!document.querySelector(".tree-side")')
  const splitEmpty = await run(`(()=>{
    const preview=document.querySelector('.file-preview-empty').getBoundingClientRect()
    const tree=document.querySelector('.tree-side').getBoundingClientRect()
    return preview.width>tree.width && Math.abs(preview.right-tree.left)<1
  })()`)
  const filter = 'document.querySelector(".project-file-filter input")'
  const typeFilter = value => run(`(()=>{
    const input=${filter};input.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(value)});
    input.dispatchEvent(new Event('input',{bubbles:true}))
  })()`)
  const pressFilter = key => run(`${filter}.dispatchEvent(new KeyboardEvent('keydown',{key:${JSON.stringify(key)},bubbles:true,cancelable:true}))`)
  await wait('!!document.querySelector(`[title="/docs"]`)')
  await run('document.querySelector(`[title="/docs"]`).click()')
  await typeFilter('dra')
  await wait('document.querySelector(`[role="option"][title="draft.txt"]`)?.disabled===false')
  await run('window.finishIndex()')
  await typeFilter('slow')
  await wait('!!window.finishSlow')
  await typeFilter('empty')
  await wait('document.querySelector(".project-file-results").innerText.includes("dock.noMatchingFiles")')
  await typeFilter('paper')
  await wait('document.querySelectorAll(`[role="option"] mark`).length===2')
  await run('window.finishSlow()')
  await typeFilter('paper ')
  await pressFilter('ArrowDown')
  await typeFilter('paper2')
  await wait('!!window.finishNarrow')
  await wait('document.querySelector(`[role="option"][aria-selected=true]`)?.title==="papers/paper2.txt"')
  await run('window.finishNarrow()')
  await wait('document.querySelectorAll(`[role="option"]`).length===2 && document.querySelector(`[role="option"][aria-selected=true]`)?.title==="papers/paper2.txt"')
  const paperCalls = await run('window.searchCalls.filter(q=>q==="paper").length')
  await typeFilter('paper')
  await wait('document.querySelector(`[role="option"][aria-selected=true]`)?.title==="papers/paper2.txt"')
  await typeFilter('unknown')
  await wait('!!window.finishUnknown')
  await wait('document.querySelectorAll(`[role="option"]:disabled`).length===2')
  await pressFilter('Enter')
  if (await run('!!document.querySelector(".preview-tab-selected")')) throw Error('Stale row opened during search')
  await typeFilter('paper')
  await run('window.finishUnknown()')
  await wait('document.querySelector(`[role="option"][aria-selected=true]`)?.title==="papers/paper2.txt"')
  if (await run('window.searchCalls.filter(q=>q==="paper").length') !== paperCalls) throw Error('Backspace issued another search for the cached snapshot')
  await pressFilter('Enter')
  await wait('document.querySelector(`.preview-tabs [aria-selected="true"]`)?.title==="/papers/paper2.txt"')
  await run("window.indexRevision='v2'")
  await wait('document.querySelectorAll("[role=option]").length===1 && document.querySelector(`[role="option"][aria-selected=true]`)?.title==="paper.txt"', 7000)
  await typeFilter('empty')
  await wait('!!window.finishEmpty')
  await wait('document.querySelector(`[role="option"]:disabled`)?.title==="paper.txt"')
  await run('window.finishEmpty()')
  await wait('document.querySelector(".project-file-results").innerText.includes("dock.noMatchingFiles")')
  await typeFilter('draft.')
  await wait('!!window.finishDraft')
  if (await run('!!document.querySelector(`[role="option"][title="draft.txt"]:enabled`)')) throw Error('Deleted directory entry returned as an actionable match')
  await run('window.finishDraft()')
  await typeFilter('longlookup')
  await wait('!!window.finishLong')
  await run("window.indexRevision='v3'")
  await wait("window.seenIndex==='v3'", 7000)
  await pause(100)
  if (await run('window.searchCalls.filter(q=>q==="longlookup").length') !== 1) throw Error('Index polling restarted an in-flight search')
  await run('window.finishLong()')
  await wait('document.querySelector(".project-file-results").innerText.includes("dock.noMatchingFiles")')
  await typeFilter('paper')
  await wait('document.querySelectorAll("[role=option]:enabled").length===2 && document.querySelector("[role=listbox]").ariaBusy==="false"')
  await pressFilter('Escape')
  await wait(`${filter}.value==='' && document.querySelector('[title="/docs"]').ariaExpanded==='true' && document.querySelector('[title="/papers"]').ariaExpanded==='false'`)
  await typeFilter('papers/pap')
  await wait('document.querySelector(`[role="option"]`)?.querySelectorAll("mark").length===2')
  await typeFilter('page')
  await wait('!!document.querySelector(".project-file-results > button")')
  await run('document.querySelector(".project-file-results > button").click()')
  await wait('document.querySelectorAll(".project-file-results [role=option]").length===2 && !document.querySelector(".project-file-results > button")')
  await typeFilter('missing')
  await wait('document.querySelector(".project-file-results").innerText.includes("dock.noMatchingFiles")')
  await run('document.querySelector(".project-file-filter button").click()')
  await wait(`${filter}.value===''`)
  await run('document.querySelector(".preview-tab-close").click()')
  await run(`document.querySelector('[title="dock.maximize"]').click()`)
  await wait('!!window.__fixture.focus')
  const escape=handled=>run(`(()=>{const e=new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true});if(${handled})e.preventDefault();document.querySelector('.tool-dock').dispatchEvent(e)})()`)
  await escape(true); await pause(30)
  if (!await run('!!window.__fixture.focus')) throw Error('A consumed Escape closed the dock')
  await escape(false); await wait('!window.__fixture.focus')
  await run("window.__fixture.choose('page')")
  const documentView = "document.querySelector('.preview-document[aria-hidden=false]')"
  await wait(documentView + "?.innerText.includes('files.missingTitle')")
  await run("window.pageState='unreadable';" + documentView + ".querySelector('button').click()")
  await wait(documentView + "?.innerText.includes('files.loadFailed')")
  await run("window.pageState='ready';" + documentView + ".querySelector('button').click()")
  await wait(documentView + "?.innerText.includes('Interactive HTML')")
  await wait(`!!document.querySelector('[title="dock.render"]')`)
  await run(`document.querySelector('[title="dock.render"]').click()`)
  await wait('!!document.querySelector("iframe")')
  const jump = async line => {
    await run(`Array.from(document.querySelectorAll('.md a')).find(a=>a.getAttribute('href').endsWith(':${line}')).click()`)
    await wait(`(()=>{
      const row=document.querySelector('.preview-document[aria-hidden=false] .source-line[aria-current="location"]')
      if (row?.querySelector('small').textContent!=='${line}') return false
      const view=row.closest('.text-document-body').getBoundingClientRect(), bounds=row.getBoundingClientRect()
      return Math.abs((bounds.top+bounds.bottom-view.top-view.bottom)/2)<3
    })()`)
  }
  await jump(187)
  await jump(196)
  await run("document.querySelector('.text-document-body').scrollTop=0")
  await jump(196)
  if (await run("document.querySelectorAll('.preview-tabs [role=tab]').length") !== 1) throw Error('Line links opened duplicate tabs')
  await run(`document.querySelector('[title="dock.render"]').click()`)
  await wait('!!document.querySelector("iframe")')
  await pause(250)
  await run('window.__fixture.show(false)')
  const hidden = await run('document.querySelector("iframe").getClientRects().length===0')
  await run('window.__fixture.show(true)')
  const start = await run('(()=>{const r=document.querySelector(".cursor-col-resize").getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+200}})()')
  win.webContents.debugger.attach('1.3')
  const input = event => win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', event)
  await input({ type: 'mouseMoved', x: start.x, y: start.y })
  await input({ type: 'mousePressed', x: start.x, y: start.y, button: 'left', clickCount: 1 })
  const during = await run('document.body.classList.contains("resizing-col") && getComputedStyle(document.querySelector("iframe")).pointerEvents==="none"')
  await input({ type: 'mouseMoved', x: start.x + 100, y: start.y, button: 'left', buttons: 1 })
  await pause(80)
  await input({ type: 'mouseReleased', x: start.x + 100, y: start.y, button: 'left', clickCount: 1 })
  await wait(`document.querySelector('button[title="dock.tree"]')?.ariaPressed === 'false'`)
  await run(`document.querySelector('button[title="dock.tree"]').click()`)
  await wait('!!document.querySelector(".tree-overlay .project-file-filter")')
  await typeFilter('paper')
  await pressFilter('Escape')
  await wait(`!!${filter} && ${filter}.value===''`)
  await pressFilter('Escape')
  await wait('!document.querySelector(".tree-overlay")')
  const drag = await run('({width:document.querySelector(".session-tools").clientWidth,resizing:document.body.classList.contains("resizing-col"),pointer:getComputedStyle(document.querySelector("iframe")).pointerEvents})')
  await input({ type: 'mouseMoved', x: 100, y: start.y })
  await pause(80)
  drag.afterMove = await run('document.querySelector(".session-tools").clientWidth')
  await win.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {width:2400,height:800,deviceScaleFactor:1,mobile:false})
  const inspector = () => run(`(()=>{
    const area=document.querySelector('.session-columns').getBoundingClientRect()
    const pane=document.querySelector('.session-tools')
    return {left:area.left,right:area.right,width:pane.clientWidth,full:!!document.querySelector('.session-columns[data-fullscreen]'),
      closed:pane.hidden,groups:document.querySelectorAll('.group-head').length,
      dragging:document.body.classList.contains('resizing-col')}
  })()`)
  const initial = await inspector()
  const moveTo = async x => { await input({type:'mouseMoved',x,y:200,buttons:1}); await pause(50) }
  const releaseAt = x => input({type:'mouseReleased',x,y:200,button:'left',clickCount:1})
  async function grabRail() {
    const x = await run("(()=>{const r=document.querySelector('.session-columns > [role=separator]').getBoundingClientRect();return r.x+r.width/2})()")
    await input({type:'mouseMoved',x,y:200})
    await input({type:'mousePressed',x,y:200,button:'left',clickCount:1})
  }
  await grabRail()
  await moveTo(initial.left+160)
  const wide = await inspector()
  if (wide.full || wide.width<=1100 || wide.width<=(initial.right-initial.left)*.54) throw Error('Rail stopped before the fullscreen threshold')
  await moveTo(initial.left+116)
  const full = await inspector()
  if (!full.full || full.groups!==initial.groups || full.dragging) throw Error('Dragging left must maximize the workspace and end the drag')
  await releaseAt(initial.left+116)
  await escape(false)
  await wait("!window.__fixture.focus")
  if ((await inspector()).width!==initial.width) throw Error('Escape must restore the pre-drag width')
  await grabRail()
  await moveTo(initial.right-125)
  if ((await inspector()).closed) throw Error('Rail collapsed above its threshold')
  await moveTo(initial.right-115)
  const closed = await inspector()
  if (!closed.closed || closed.dragging) throw Error('Dragging right must collapse the workspace and end the drag')
  await releaseAt(initial.right-115)
  await run("document.querySelector('#rail-toggle').click()")
  await wait("!document.querySelector('.session-tools').hidden")
  if ((await inspector()).width!==initial.width) throw Error('Reopening must restore the pre-drag width')
  await grabRail()
  await moveTo(initial.left+160)
  await releaseAt(initial.left+160)
  if (Number(await run("localStorage.getItem('preview-test-width')"))!==wide.width) throw Error('Wide split was not saved')
  await win.webContents.debugger.sendCommand('Emulation.clearDeviceMetricsOverride')
  const narrower = await inspector()
  if (narrower.full || narrower.width>=wide.width) throw Error('Window resize must fit the split without maximizing it')
  await grabRail()
  const movedX = narrower.right-narrower.width+31
  await moveTo(movedX)
  await releaseAt(movedX)
  if (Math.abs((await inspector()).width-(narrower.width-31))>1) throw Error('Drag jumped to the stored width after a window resize')
  const fitted = await inspector()
  await grabRail()
  await moveTo(fitted.left+100)
  await releaseAt(fitted.left+100)
  await wait("!!document.querySelector('[title=\"dock.restore\"]')")
  await run("document.querySelector('[title=\"dock.restore\"]').click()")
  await wait("!window.__fixture.focus")
  if ((await inspector()).width!==fitted.width) throw Error('Restore button must return to the fitted split width')
  await win.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {width:860,height:700,deviceScaleFactor:1,mobile:false})
  await wait("!!document.querySelector('.session-columns[data-fullscreen]')")
  await run("document.querySelector('[title=\"dock.restore\"]').click()")
  await wait("document.querySelector('.session-tools').hidden")
  await run("document.querySelector('#rail-toggle').click()")
  await wait("!!document.querySelector('.session-columns[data-fullscreen]') && !document.querySelector('.session-tools').hidden")
  await win.webContents.debugger.sendCommand('Emulation.clearDeviceMetricsOverride')
  await wait("!document.querySelector('.session-columns[data-fullscreen]')")
  win.webContents.debugger.detach()
  await run('window.__fixture.show(false)')
  await wait("document.querySelector('.session-tools').hidden")
  await run("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())))")
  await jump(215)
  await wait("document.querySelector('.preview-tabs [aria-selected=true]')?.title==='/contracts/active_amendments.py'")
  await jump(187)
  if (await run("document.querySelectorAll('.preview-tabs [role=tab]').length") !== 2) throw Error('Returning to a line link duplicated a tab')
  await jump(12)
  await wait("document.querySelector('.preview-tabs [aria-selected=true]')?.title==='/Makefile'")
  await jump(15)
  await wait("document.querySelector('.preview-tabs [aria-selected=true]')?.title==='/Dockerfile'")
  const images = []
  for (const [name, [naturalWidth]] of Object.entries(dimensions)) {
    await run(`window.__fixture.choose(${JSON.stringify(name)})`)
    await wait(`document.querySelector('.preview-document[aria-hidden=false] img')?.complete && document.querySelector('.preview-document[aria-hidden=false] img').naturalWidth===${naturalWidth}`)
    images.push(await run(`(()=>{const img=document.querySelector('.preview-document[aria-hidden=false] img'),v=document.querySelector('.preview-viewport'),r=img.getBoundingClientRect();return{name:${JSON.stringify(name)},width:r.width,height:r.height,viewportWidth:v.clientWidth,viewportHeight:v.clientHeight}})()`))
  }
  await run("document.querySelector('.tree-file[title=\"/.python-version\"]').click()")
  await wait("document.querySelector('.preview-document[aria-hidden=false] .source-line code')?.textContent==='3.12'")
  await run("document.querySelector('.tree-file[title=\"/.DS_Store\"]').click()")
  await wait("document.querySelector('.preview-document[aria-hidden=false]').textContent.includes('files.noPreview')")
  console.log(RESULT + JSON.stringify({ splitEmpty, hidden, during, drag, images }))
  win.destroy()
  app.quit()
}

if (process.versions.electron) {
  browserFixture().catch(error => { console.error(error); require('electron').app.exit(1) })
} else {
  const test = require('node:test'), assert = require('node:assert/strict')
  test('shared preview window hides its content, releases iframe drags and fits image aspect ratios', { timeout: 30000 }, async () => {
    const directory = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'lumi-preview-interaction-'))
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
    try {
      const { stdout, stderr } = await require('node:util').promisify(require('node:child_process').execFile)(require('electron'), [__filename, directory], { env, timeout: 25000, maxBuffer: 1024 * 1024 })
      const result = stdout.split('\n').find(line => line.startsWith(RESULT))
      assert.ok(result, 'Electron exited before reporting the preview checks.\n' + stderr)
      const { splitEmpty, hidden, during, drag, images } = JSON.parse(result.slice(RESULT.length))
      assert.equal(splitEmpty, true, 'The empty preview must reserve its reading area alongside the tree')
      assert.equal(hidden, true, 'The active document must inherit the closed window visibility')
      assert.equal(during, true, 'The parent must own drag events over iframe content')
      assert.equal(drag.width, 340, 'An ordinary drag must track the pointer by 100 pixels')
      assert.equal(drag.resizing, false, 'Mouse release must clean up drag state')
      assert.equal(drag.pointer, 'auto', 'The HTML document must become interactive again')
      assert.equal(drag.afterMove, drag.width, 'Moving after release must not resize the pane')
      for (const image of images) {
        assert.ok(image.width > 0 && image.width <= image.viewportWidth, image.name + ' width')
        assert.ok(image.height > 0 && image.height <= image.viewportHeight, image.name + ' height')
      }
    } finally { await fs.rm(directory, { recursive: true, force: true }) }
  })
}
