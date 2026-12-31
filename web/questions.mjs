// The two Codex question transports have different lifetimes. A tool request
// is answered via JSON-RPC, an async message is answered as input to the turn.
const safeString=(s,max)=>typeof s==='string'&&s.length<=max&&!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(s);
const filled=(s,max)=>safeString(s,max)&&!!s.trim();

export function normalizeQuestions(list,asyncMessage=false){
  if(!Array.isArray(list)||!list.length||list.length>12)return null;
  const seen=new Set(),out=[];
  for(const [index,q] of list.entries()){
    if(!q||q.isSecret)return null; // Do not collect passwords through the question UI.
    const id=asyncMessage?'q'+index:q.id;
    const header=q.header??'',question=asyncMessage?q.title:q.question;
    if(!filled(id,256)||seen.has(id)||!filled(question,8000)||!safeString(header,500))return null;
    seen.add(id);
    if(q.options!=null&&(!Array.isArray(q.options)||q.options.length>32))return null;
    const options=[];
    for(const o of q.options||[]){
      const label=asyncMessage?o:o?.label,description=asyncMessage?'':o?.description??'';
      if(!filled(label,2000)||!safeString(description,4000))return null;
      options.push({label,description});
    }
    out.push({id,header,question,isOther:asyncMessage||!!q.isOther,isSecret:false,options:options.length?options:null});
  }
  return out;
}

// Use the server's original labels and IDs. Never let the client choose the
// RPC request or smuggle a hidden answer for another form.
export function parseReply(questions,answers){
  if(!Array.isArray(answers)||answers.length!==questions.length)return null;
  const entries=[],values=[];
  for(const [i,q] of questions.entries()){
    const a=answers[i];
    if(!a||typeof a!=='object'||Array.isArray(a)||Object.keys(a).length!==1)return null;
    const custom=Object.hasOwn(a,'text');
    const value=custom?a.text:(Number.isSafeInteger(a.choice)?q.options?.[a.choice]?.label:null);
    if(!filled(value,4000))return null;
    const text=custom?value.trim():value;
    values.push(text);
    entries.push([q.id,{answers:[custom&&q.isOther&&q.options?.length?'user_note: '+text:text]}]);
  }
  return {native:Object.fromEntries(entries),values};
}

export function formatReply(questions,values){
  return questions.map((q,i)=>q.question+'\n'+values[i]).join('\n\n');
}
