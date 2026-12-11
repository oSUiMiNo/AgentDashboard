(function(){
var 硝子='--glass-thumb-y:none;--glass-thumb-x:none;--glass-thumb-tint:rgb(255 255 255 / 2%);--glass-thumb-tint-hot:rgb(255 255 255 / 6%);--glass-thumb-edge:transparent;--glass-thumb-shadow:inset 0 0 0 1px rgb(0 0 0 / 8%);--glass-thumb-blur:blur(1.5px) saturate(1.15) brightness(1.05);';
var 太=10,余=1,短=28,見せる=900,窓=1200,続く=150,長く=3000;
var 層=null,状態=[],意図時=-1e9,意図的=null,意図指=false,押す=null,最後=null,回る=false;
function 根(){return document.scrollingElement||document.documentElement}
function 覚(t,指){意図時=Date.now();意図的=t&&t.nodeType?t:null;意図指=!!指}
function 意(el){if(押す&&el.contains(押す))return true;return !!意図的&&Date.now()-意図時<=窓&&el.contains(意図的)}
function 送(v){return v==='auto'||v==='scroll'||v==='overlay'}
function 許(el){
var r={y:false,x:false},a,b;
if(el===根()){a=getComputedStyle(el);b=getComputedStyle(document.body||el);r.y=a.overflowY!=='hidden'&&b.overflowY!=='hidden';r.x=a.overflowX!=='hidden'&&b.overflowX!=='hidden'}
else{a=getComputedStyle(el);r.y=送(a.overflowY);r.x=送(a.overflowX)}
return r}
function 層用(){
if(!層||!層.isConnected){
層=document.createElement('ad-scroll-layer');
層.setAttribute('style',硝子+'all:initial!important;display:block!important;position:fixed!important;left:0!important;top:0!important;width:100px!important;height:100px!important;overflow:visible!important;z-index:2147483647!important;pointer-events:none!important');
(document.body||document.documentElement).appendChild(層)}
return 層}
function 倍率(){if(!層)return 1;var r=層.getBoundingClientRect(),w=層.offsetWidth;return w>0&&r.width>0?r.width/w:1}
function 箱(el){
if(el===根())return{l:0,t:0,r:el.clientWidth,b:el.clientHeight};
/* zoom・変形の倍率（client は倍率の外）。アプリ側の箱の矩形と同じ作法 */
var q=el.getBoundingClientRect(),sx=el.offsetWidth>0?q.width/el.offsetWidth:1,sy=el.offsetHeight>0?q.height/el.offsetHeight:1,l=q.left+el.clientLeft*sx,t=q.top+el.clientTop*sy;
return{l:l,t:t,r:l+el.clientWidth*sx,b:t+el.clientHeight*sy}}
function 基(a,出){return 'all:initial!important;display:block!important;position:absolute!important;left:0!important;top:0!important;box-sizing:border-box!important;border:0!important;border-radius:0!important;background-image:var(--glass-thumb-'+a+')!important;box-shadow:var(--glass-thumb-shadow)!important;-webkit-backdrop-filter:var(--glass-thumb-blur)!important;backdrop-filter:var(--glass-thumb-blur)!important;touch-action:none!important;transition:opacity '+(出?90:320)+'ms ease,background-color 120ms ease!important;'}
function 置(s){
var el=s.el,b=箱(el),m=倍率(),v={l:Math.max(b.l,0),t:Math.max(b.t,0),r:Math.min(b.r,innerWidth),b:Math.min(b.b,innerHeight)};
if(v.r-v.l<1||v.b-v.t<1){s.f.setAttribute('style','all:initial!important;display:none!important');return}
s.f.setAttribute('style','all:initial!important;display:block!important;position:fixed!important;overflow:hidden!important;pointer-events:none!important;left:'+(v.l/m)+'px!important;top:'+(v.t/m)+'px!important;width:'+((v.r-v.l)/m)+'px!important;height:'+((v.b-v.t)/m)+'px!important');
var 縦=s.ok.y&&el.scrollHeight-el.clientHeight>1,横=s.ok.x&&el.scrollWidth-el.clientWidth>1,出=s.見||!!s.掴;
['y','x'].forEach(function(a){
var t=s[a],要=a==='y'?縦:横;
if(!要){s.道[a]=0;t.setAttribute('style','all:initial!important;display:none!important');return}
var 全=a==='y'?el.scrollHeight:el.scrollWidth,見長=a==='y'?el.clientHeight:el.clientWidth,位=a==='y'?el.scrollTop:el.scrollLeft;
var 線=Math.max(0,(a==='y'?b.b-b.t:b.r-b.l)-余*2-((a==='y'?横:縦)?太+余:0));
var 長=Math.min(線,Math.max(短,線*見長/全)),道=Math.max(0,線-長),進=全-見長>0?Math.min(1,Math.max(0,位/(全-見長))):0;
s.道[a]=道;
var x=a==='y'?b.r-余-太:b.l+余+道*進,y=a==='y'?b.t+余+道*進:b.b-余-太;
if(!s.掴&&覆(el,Math.max(x,v.l),Math.max(y,v.t),Math.min(x+(a==='y'?太:長),v.r),Math.min(y+(a==='y'?長:太),v.b))){t.setAttribute('style','all:initial!important;display:none!important');return}
t.setAttribute('style',基(a,出)+'width:'+((a==='y'?太:長)/m)+'px!important;height:'+((a==='y'?長:太)/m)+'px!important;transform:translate('+((x-v.l)/m)+'px,'+((y-v.t)/m)+'px)!important;opacity:'+(出?1:0)+'!important;pointer-events:'+(出?'auto':'none')+'!important;background-color:var(--glass-thumb-tint'+(s.載||s.掴?'-hot':'')+')!important')})}
function 覆(el,l,t,r,b){if(el===根()||r-l<1||b-t<1||!document.elementsFromPoint)return false;var a=document.elementsFromPoint((l+r)/2,(t+b)/2);for(var i=0;i<a.length;i++){if(層&&層.contains(a[i]))continue;return !el.contains(a[i])}return false}
function 止(el,dx,dy){if(el===根())return false;var ok=許(el);if(!ok.x&&!ok.y)return false;var c=getComputedStyle(el),f=function(w){return w==='contain'||w==='none'};return !!((dy&&f(c.overscrollBehaviorY))||(dx&&f(c.overscrollBehaviorX)))}
function 箱へ(t){if(!層||!t||!t.nodeType||!層.contains(t))return t;for(var i=0;i<状態.length;i++)if(状態[i].f.contains(t))return 状態[i].el;return null}
function 残(el,a,v){if(!v)return false;var ok=許(el);if(!ok[a])return false;var p=a==='y'?el.scrollTop:el.scrollLeft,m=a==='y'?el.scrollHeight-el.clientHeight:el.scrollWidth-el.clientWidth;return v>0?p<m-0.5:p>0.5}
function 連(e,dx,dy){for(var el=e;el;el=el.parentElement){if(残(el,'y',dy)||残(el,'x',dx)){el.scrollBy(dx,dy);return}if(止(el,dx,dy))return}}
function 下(x,y,外){var a=document.elementsFromPoint?document.elementsFromPoint(x,y):[];for(var i=0;i<a.length;i++){if(層&&層.contains(a[i]))continue;return 外.contains(a[i])?a[i]:外}return 外}
function 予(s){clearTimeout(s.時);s.時=null;if(s.掴||s.載)return;s.時=setTimeout(function(){s.時=null;s.見=false;置(s)},見せる)}
function 回(){
if(回る)return;回る=true;
requestAnimationFrame(function コマ(){
var n=0;
for(var i=状態.length-1;i>=0;i--){var s=状態[i];if(!s.el.isConnected){s.f.remove();状態.splice(i,1);continue}if(s.見||s.掴){置(s);n++}}
if(n)requestAnimationFrame(コマ);else 回る=false})}
function 見(s){if(!s.f.isConnected)層用().appendChild(s.f);s.見=true;置(s);予(s);回()}
function 探(el){for(var i=0;i<状態.length;i++)if(状態[i].el===el)return 状態[i];return null}
function 繋(s,a,t){
t.addEventListener('pointerdown',function(e){
if(e.button!==0)return;e.preventDefault();e.stopPropagation();t.setPointerCapture(e.pointerId);
var el=s.el,送り=a==='y'?el.scrollHeight-el.clientHeight:el.scrollWidth-el.clientWidth;
s.掴={id:e.pointerId,始:a==='y'?e.clientY:e.clientX,元:a==='y'?el.scrollTop:el.scrollLeft,比:s.道[a]>0?送り/s.道[a]:0};見(s)});
t.addEventListener('pointermove',function(e){
var g=s.掴;if(!g||g.id!==e.pointerId)return;
var d=(a==='y'?e.clientY:e.clientX)-g.始;if(a==='y')s.el.scrollTop=g.元+d*g.比;else s.el.scrollLeft=g.元+d*g.比});
function 離(e){if(!s.掴||s.掴.id!==e.pointerId)return;s.掴=null;予(s);置(s)}
t.addEventListener('pointerup',離);t.addEventListener('pointercancel',離);t.addEventListener('lostpointercapture',離);
t.addEventListener('click',function(e){e.stopPropagation()});
t.addEventListener('pointerenter',function(){s.載=true;clearTimeout(s.時);s.時=null;置(s)});
t.addEventListener('pointerleave',function(){s.載=false;if(s.見)予(s);置(s)});
t.addEventListener('wheel',function(e){if(e.ctrlKey)return;e.preventDefault();var u=下(e.clientX,e.clientY,s.el);覚(u);var c=new WheelEvent('wheel',{bubbles:true,cancelable:true,composed:true,deltaX:e.deltaX,deltaY:e.deltaY,deltaZ:e.deltaZ,deltaMode:e.deltaMode,clientX:e.clientX,clientY:e.clientY,screenX:e.screenX,screenY:e.screenY,ctrlKey:e.ctrlKey,shiftKey:e.shiftKey,altKey:e.altKey,metaKey:e.metaKey});if(!u.dispatchEvent(c))return;var k=e.deltaMode===1?16:1,dx=e.deltaMode===2?e.deltaX*s.el.clientWidth:e.deltaX*k,dy=e.deltaMode===2?e.deltaY*s.el.clientHeight:e.deltaY*k;if(e.shiftKey&&!dx){dx=dy;dy=0}連(u,dx,dy)},{passive:false})}
function 作(el){
var ok=許(el);if(!ok.x&&!ok.y)return null;
var f=document.createElement('ad-scroll-frame'),s={el:el,f:f,ok:ok,道:{y:0,x:0},見:false,載:false,掴:null,時:null,前:Date.now()};
['y','x'].forEach(function(a){var t=document.createElement('ad-scroll-thumb');t.setAttribute('data-axis',a);s[a]=t;f.appendChild(t);繋(s,a,t)});
層用().appendChild(f);状態.push(s);return s}
var 静={capture:true,passive:true};
document.addEventListener('wheel',function(e){覚(e.target)},静);
document.addEventListener('touchmove',function(e){覚(e.target,1)},静);
document.addEventListener('touchend',function(e){覚(e.target,1)},静);
document.addEventListener('keydown',function(e){var w=e.target;if(w&&w.nodeType===1&&(w.isContentEditable||/^(INPUT|TEXTAREA|SELECT)$/.test(w.tagName))&&e.key!=='PageUp'&&e.key!=='PageDown')return;if(/^(Page(Up|Down)|Home|End|Arrow(Up|Down|Left|Right)| )$/.test(e.key)){var b=e.target===document.body||e.target===document.documentElement;覚(b&&最後&&最後.isConnected?最後:e.target)}},true);
document.addEventListener('pointerdown',function(e){if(e.button!==0&&e.button!==1)return;var g=箱へ(e.target);押す=g&&g.nodeType?g:null;最後=押す;覚(g)},静);
function 離(){押す=null}
document.addEventListener('pointerup',離,静);
document.addEventListener('pointercancel',離,静);
document.addEventListener('contextmenu',離,静);
window.addEventListener('blur',離);
document.addEventListener('scroll',function(e){
var el=e.target===document?根():e.target;if(!el||el.nodeType!==1)return;
for(var i=状態.length-1;i>=0;i--)if(!状態[i].el.isConnected){状態[i].f.remove();状態.splice(i,1)}
var s=探(el),今=Date.now(),前=s?s.前:-1e9;if(s)s.前=今;if(s&&s.掴){見(s);return}
if(s&&s.見&&意図指&&意図的&&el.contains(意図的)&&今-意図時<=長く&&今-前<=続く){見(s);return}
if(!意(el)){if(s&&s.見)回();return}
if(s&&!s.見)s.ok=許(el);s=s||作(el);if(s)見(s)},静);
var 地=function(el){return el?getComputedStyle(el).backgroundColor:'rgba(0, 0, 0, 0)'};
if(地(document.documentElement)==='rgba(0, 0, 0, 0)'&&地(document.body)==='rgba(0, 0, 0, 0)')document.documentElement.style.background='#fff';
})()
