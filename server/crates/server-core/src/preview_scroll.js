(function(){
/*SCROLL_LENS*/
var 太=10,余=1,短=28,見せる=900,窓=1200,続く=150,長く=3000;
var 層=null,状態=[],意図時=-1e9,意図的=null,意図指=false,押す=null,最後=null,回る=false,場元=createScrollLens(document),止める=false;
function 媒(q){return !!(window.matchMedia&&window.matchMedia(q).matches)}
function 新(t,a){return{場:場元.attach(t,a,4),長:0,手前:0,奥:0,広:0,前:null,速:0,強:0,勢:0,濃:0,流:0}}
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
層.setAttribute('style','all:initial!important;display:block!important;position:fixed!important;left:0!important;top:0!important;width:100px!important;height:100px!important;overflow:visible!important;z-index:2147483647!important;pointer-events:none!important');
(document.body||document.documentElement).appendChild(層)}
return 層}
function 倍率(){if(!層)return 1;var r=層.getBoundingClientRect(),w=層.offsetWidth;return w>0&&r.width>0?r.width/w:1}
function 箱(el){
if(el===根())return{l:0,t:0,r:el.clientWidth,b:el.clientHeight};
/* zoom・変形の倍率（client は倍率の外）。アプリ側の箱の矩形と同じ作法 */
var q=el.getBoundingClientRect(),sx=el.offsetWidth>0?q.width/el.offsetWidth:1,sy=el.offsetHeight>0?q.height/el.offsetHeight:1,l=q.left+el.clientLeft*sx,t=q.top+el.clientTop*sy;
return{l:l,t:t,r:l+el.clientWidth*sx,b:t+el.clientHeight*sy}}
var 基='all:initial!important;display:block!important;position:absolute!important;left:0!important;top:0!important;box-sizing:border-box!important;touch-action:none!important;',無='all:initial!important;display:none!important';
function 置(s){
var el=s.el,b=箱(el),m=倍率(),v={l:Math.max(b.l,0),t:Math.max(b.t,0),r:Math.min(b.r,innerWidth),b:Math.min(b.b,innerHeight)};
if(v.r-v.l<1||v.b-v.t<1){s.可={y:false,x:false};s.f.setAttribute('style','all:initial!important;display:none!important');return}
s.f.setAttribute('style','all:initial!important;display:block!important;position:fixed!important;overflow:hidden!important;pointer-events:none!important;left:'+(v.l/m)+'px!important;top:'+(v.t/m)+'px!important;width:'+((v.r-v.l)/m)+'px!important;height:'+((v.b-v.t)/m)+'px!important');
var 縦=s.ok.y&&el.scrollHeight-el.clientHeight>1,横=s.ok.x&&el.scrollWidth-el.clientWidth>1,出=s.見||!!s.掴,塗=媒('(forced-colors: active)');
['y','x'].forEach(function(a){
var t=s[a],g=s.動[a],要=a==='y'?縦:横,可=false;
if(要){
var 全=a==='y'?el.scrollHeight:el.scrollWidth,見長=a==='y'?el.clientHeight:el.clientWidth,位=a==='y'?el.scrollTop:el.scrollLeft;
var 線=Math.max(0,(a==='y'?b.b-b.t:b.r-b.l)-余*2-((a==='y'?横:縦)?太+余:0));
var 長=Math.min(線,Math.max(短,線*見長/全)),道=Math.max(0,線-長),進=全-見長>0?Math.min(1,Math.max(0,位/(全-見長))):0;
s.道[a]=道;g.長=長/m;
var x=a==='y'?b.r-余-太:b.l+余+道*進,y=a==='y'?b.t+余+道*進:b.b-余-太;
g.手前=(a==='y'?y-v.t:x-v.l)/m;g.奥=(a==='y'?v.b-y-長:v.r-x-長)/m;g.広=(太+余+(a==='y'?x-v.l:y-v.t))/m;
可=!!s.掴||!覆(el,Math.max(x,v.l),Math.max(y,v.t),Math.min(x+(a==='y'?太:長),v.r),Math.min(y+(a==='y'?長:太),v.b),a);
s.所[a]='width:'+((a==='y'?太:長)/m)+'px!important;height:'+((a==='y'?長:太)/m)+'px!important;transform:translate('+((x-v.l)/m)+'px,'+((y-v.t)/m)+'px)!important;'
}else s.道[a]=0;
s.可[a]=可;
var 押せ=出&&可;
if(!押せ&&!g.濃){t.setAttribute('style',無);return}
t.setAttribute('style',基+s.所[a]+'pointer-events:'+(押せ?'auto':'none')+'!important'+(塗&&押せ?';background:CanvasText!important':''))})}
function 進(g,出,送り,dt,熱,静){
if(!出&&!g.濃)return false;
var v=Math.abs(送り)/Math.max(dt,1);g.速+=(v-g.速)*(1-Math.exp(-dt/(v>g.速?40:180)));
g.濃+=((出?1:0)-g.濃)*(1-Math.exp(-dt/(出?45:110)));
if(静){g.強=1;g.勢=0}else{g.勢+=(((出?1+Math.min(1,g.速/2.5):0)-g.強)*0.00022-g.勢*0.019)*dt;g.強+=g.勢*dt;g.流+=-送り*0.22+dt*0.014}
var 残=出||g.濃>=0.01;if(!残){g.濃=0;g.速=0;g.強=0;g.勢=0}
g.場.update({長さ:g.長,手前:g.手前,奥:g.奥,広さ:g.広,流れ:g.流,強さ:Math.max(0,g.強),光:静?0.75:熱?1:0.5+0.5*Math.min(1,g.速/1.2),濃さ:g.濃});
return 残}
function 描(s,今){
var dt=Math.min(50,Math.max(0,今-s.時刻)),静=止める||媒('(prefers-reduced-motion: reduce)'),残=s.見||!!s.掴;s.時刻=今;
['y','x'].forEach(function(a){var g=s.動[a],位=a==='y'?s.el.scrollTop:s.el.scrollLeft,d=g.前===null?0:位-g.前;g.前=位;
if(進(g,(s.見||!!s.掴)&&s.可[a],d,dt,s.載||!!s.掴,静))残=true});
return 残}
function 捨(s){s.動.y.場.remove();s.動.x.場.remove();s.f.remove()}
/* つまみの真ん中と、箱の内側の縁の両方が塞がっている時だけ（アプリ側と同じ作法） */
function 覆(el,l,t,r,b,軸){if(el===根()||r-l<1||b-t<1||!document.elementsFromPoint)return false;
return [[(l+r)/2,(t+b)/2],軸==='y'?[l+.5,(t+b)/2]:[(l+r)/2,t+.5]].every(function(p){var a=document.elementsFromPoint(p[0],p[1]);for(var i=0;i<a.length;i++){if(層&&層.contains(a[i]))continue;return !el.contains(a[i])}return false})}
function 止(el,dx,dy){if(el===根())return false;var ok=許(el);if(!ok.x&&!ok.y)return false;var c=getComputedStyle(el),f=function(w){return w==='contain'||w==='none'};return !!((dy&&f(c.overscrollBehaviorY))||(dx&&f(c.overscrollBehaviorX)))}
function 箱へ(t){if(!層||!t||!t.nodeType||!層.contains(t))return t;for(var i=0;i<状態.length;i++)if(状態[i].f.contains(t))return 状態[i].el;return null}
function 残(el,a,v){if(!v)return false;var ok=許(el);if(!ok[a])return false;var p=a==='y'?el.scrollTop:el.scrollLeft,m=a==='y'?el.scrollHeight-el.clientHeight:el.scrollWidth-el.clientWidth;return v>0?p<m-0.5:p>0.5}
function 連(e,dx,dy){for(var el=e;el;el=el.parentElement){if(残(el,'y',dy)||残(el,'x',dx)){el.scrollBy(dx,dy);return}if(止(el,dx,dy))return}}
function 下(x,y,外){var a=document.elementsFromPoint?document.elementsFromPoint(x,y):[];for(var i=0;i<a.length;i++){if(層&&層.contains(a[i]))continue;return 外.contains(a[i])?a[i]:外}return 外}
function 予(s){clearTimeout(s.時);s.時=null;if(s.掴||s.載)return;s.時=setTimeout(function(){s.時=null;s.見=false;置(s)},見せる)}
function 回(){
if(回る)return;回る=true;
requestAnimationFrame(function コマ(){
var n=0,今=Date.now();
for(var i=状態.length-1;i>=0;i--){var s=状態[i];if(!s.el.isConnected){捨(s);状態.splice(i,1);continue}if(s.回){置(s);s.回=描(s,今);if(s.回)n++;else 置(s)}}
if(n)requestAnimationFrame(コマ);else 回る=false})}
function 見(s){if(!s.f.isConnected)層用().appendChild(s.f);s.見=true;置(s);予(s);if(!s.回){s.回=true;s.時刻=Date.now();s.動.y.前=s.el.scrollTop;s.動.x.前=s.el.scrollLeft}回()}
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
var f=document.createElement('ad-scroll-frame'),s={el:el,f:f,ok:ok,道:{y:0,x:0},見:false,載:false,掴:null,時:null,前:Date.now(),可:{y:false,x:false},所:{},動:{},回:false,時刻:0};
['y','x'].forEach(function(a){var t=document.createElement('ad-scroll-thumb');t.setAttribute('data-axis',a);s[a]=t;f.appendChild(t);繋(s,a,t);s.動[a]=新(t,a)});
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
for(var i=状態.length-1;i>=0;i--)if(!状態[i].el.isConnected){捨(状態[i]);状態.splice(i,1)}
var s=探(el),今=Date.now(),前=s?s.前:-1e9;if(s)s.前=今;if(s&&s.掴){見(s);return}
if(s&&s.見&&意図指&&意図的&&el.contains(意図的)&&今-意図時<=長く&&今-前<=続く){見(s);return}
if(!意(el)){if(s&&s.見)回();return}
if(s&&!s.見)s.ok=許(el);s=s||作(el);if(s)見(s)},静);
/* アプリの設定の「静止」は、親からの知らせで受ける（中からは見えない） */
addEventListener('message',function(e){var d=e.data;if(d&&typeof d==='object'&&typeof d.__scrollStill==='boolean')止める=d.__scrollStill});
/* 絵の用意は数十 ms 掛かるので、手の空いた時に済ませる */
var 空いたら=window.requestIdleCallback||function(f){setTimeout(f,500)};
空いたら(function(){場元.prepare('y');空いたら(function(){場元.prepare('x')})});
var 地=function(el){return el?getComputedStyle(el).backgroundColor:'rgba(0, 0, 0, 0)'};
if(地(document.documentElement)==='rgba(0, 0, 0, 0)'&&地(document.body)==='rgba(0, 0, 0, 0)')document.documentElement.style.background='#fff';
})()
