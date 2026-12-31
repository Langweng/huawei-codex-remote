// Run with: node bundle-math.mjs /path/to/node_modules/katex
// Appends the local distribution to the two allowlisted static assets.
// Edit the source above the marker normally. No CDN, new endpoints or CSP changes.
import {readFileSync, writeFileSync, renameSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
const here=fileURLToPath(new URL('.',import.meta.url));
const dir=process.argv[2];
if(!dir)throw Error('Pass a local KaTeX package directory');
const read=name=>readFileSync(join(dir,name),'utf8');
const pkg=JSON.parse(read('package.json'));
if(pkg.name!=='katex'||!/^0\.16\.\d+$/.test(pkg.version))throw Error('Expected KaTeX 0.16.x');
const marker='/* === Generated KaTeX assets (bundle-math.mjs) === */';
const license='/*! KaTeX '+pkg.version+'\n'+read('LICENSE').trim()+'\n*/';
const fontData=[];
const css=read('dist/katex.min.css').replace(/@font-face\{([^}]+)\}/g,(_,rule)=>{
  const [,family,style,weight,filename]=rule.match(/font-family:"?(\w+)"?;font-style:(\w+);font-weight:(\d+);src:url\(fonts\/([\w-]+\.woff2)\)/);
  const bytes=readFileSync(join(dir,'dist/fonts',filename));
  if(bytes.toString('ascii',0,4)!=='wOF2')throw Error('Unexpected font format');
  fontData.push([family,style,weight,bytes.toString('base64')]);
  return '';
});
if(fontData.length!==20||/url\(|@import/.test(css))throw Error('Unexpected KaTeX CSS');
const fonts='(function loadMathFonts(faces){\n'+
  '  if(!window.FontFace||!document.fonts)return;\n'+
  '  for(const [family,style,weight,encoded] of faces){\n'+
  '    const bytes=Uint8Array.from(atob(encoded),c=>c.charCodeAt(0));\n'+
  '    document.fonts.add(new FontFace(family,bytes,{style,weight}));\n'+
  '  }\n'+
  '})([\n'+fontData.map(f=>JSON.stringify(f)).join(',\n')+'\n]);';
function update(name,bundle){
  const file=join(here,name);
  const source=readFileSync(file,'utf8').split(marker)[0].trimEnd();
  writeFileSync(file+'.next',source+'\n\n'+marker+'\n'+bundle+'\n',{mode:0o600});
  renameSync(file+'.next',file);
}
update('rich.js',[license,read('dist/katex.min.js'),fonts].join('\n'));
update('ui.css',css);
console.log('Bundled KaTeX',pkg.version,'with',fontData.length,'local fonts');
