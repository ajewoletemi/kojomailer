// Kojo Mailer Services - LEGIT SMTP Backend
// Run: npm install express nodemailer cors
// Run: node server.js  -> open http://localhost:3000
const express = require('express');
const nodemailer = require('nodemailer');
const cors = require('cors');
const path = require('path');
const app = express();
app.use(cors());
app.use(express.json({limit:'10mb'}));
app.use(express.static(__dirname));

// --- IN-MEMORY DEMO STORE - use a real DB in production ---
let smtpConfig = null;
let contacts = [
  {id:1, email:'test@example.com', name:'Test User', status:'subscribed', consentDate:new Date().toISOString(), source:'Manual - opted in'},
];
let campaigns = [];
let sendJob = { active:false, paused:false, total:0, sent:0, failed:0, logs:[] };
let unsubscribed = new Set();

function log(msg){
  const line = `[${new Date().toLocaleTimeString()}] ${msg}`;
  sendJob.logs.unshift(line);
  if(sendJob.logs.length>200) sendJob.logs.pop();
  console.log(line);
}

// --- SMTP SETUP ---
app.post('/api/smtp', async (req,res)=>{
  const {host,port,user,pass,fromName,fromEmail,secure} = req.body;
  if(!host||!user||!pass||!fromEmail) return res.json({ok:false, error:'Fill host, user, pass, from email'});
  smtpConfig = {host,port:parseInt(port)||587,user,pass,fromName:fromName||'Kojo Mailer Services',fromEmail,secure:secure==='true'||secure===true};
  try{
    const t = nodemailer.createTransport({
      host: smtpConfig.host, port: smtpConfig.port, secure: smtpConfig.secure,
      auth:{user: smtpConfig.user, pass: smtpConfig.pass}
    });
    await t.verify();
    log(`SMTP verified: ${host}:${port} as ${user}`);
    res.json({ok:true, message:'SMTP Connected & Verified ✅'});
  }catch(e){
    log(`SMTP verify failed: ${e.message}`);
    res.json({ok:false, error:'SMTP failed: '+e.message});
  }
});

app.get('/api/smtp', (req,res)=> res.json({ok:true, config: smtpConfig ? {...smtpConfig, pass:'••••••••'} : null}));

// --- CONTACTS (OPT-IN ONLY) ---
app.get('/api/contacts', (req,res)=> res.json({ok:true, contacts}));
app.post('/api/contacts', (req,res)=>{
  const {email,name,consent} = req.body;
  if(!email || !email.includes('@')) return res.json({ok:false, error:'Valid email required'});
  if(!consent) return res.json({ok:false, error:'You must confirm this contact opted in. No cold lists.'});
  if(unsubscribed.has(email.toLowerCase())) return res.json({ok:false, error:'This email unsubscribed before. Cannot re-add.'});
  if(contacts.find(c=>c.email.toLowerCase()===email.toLowerCase())) return res.json({ok:false, error:'Already in list'});
  const c = {id:Date.now(), email:email.toLowerCase(), name:name||'', status:'subscribed', consentDate:new Date().toISOString(), source:'Manual - opted in'};
  contacts.push(c);
  res.json({ok:true, contact:c});
});
app.post('/api/contacts/import', (req,res)=>{
  const {emails, consent} = req.body; // emails: "a@b.com, c@d.com"
  if(!consent) return res.json({ok:false, error:'Confirm all contacts opted in'});
  const list = (emails||'').split(/[\n,;]+/).map(s=>s.trim().toLowerCase()).filter(s=>s.includes('@'));
  let added=0;
  list.forEach(email=>{
    if(unsubscribed.has(email)) return;
    if(!contacts.find(c=>c.email===email)){ contacts.push({id:Date.now()+added, email, name:'', status:'subscribed', consentDate:new Date().toISOString(), source:'Import - opted in'}); added++; }
  });
  res.json({ok:true, added, total:contacts.length});
});
app.delete('/api/contacts/:id', (req,res)=>{
  contacts = contacts.filter(c=>c.id!=req.params.id);
  res.json({ok:true});
});

// Unsubscribe - public link in every email
app.get('/unsubscribe', (req,res)=>{
  const email = (req.query.email||'').toLowerCase();
  if(email){
    unsubscribed.add(email);
    const c = contacts.find(x=>x.email===email);
    if(c) c.status='unsubscribed';
    log(`Unsubscribed: ${email}`);
  }
  res.send(`<h2 style="font-family:sans-serif;text-align:center;margin-top:60px">You have been unsubscribed from Kojo Mailer Services.<br><small>${email}</small></h2><p style="text-align:center">You will not receive further campaigns.</p>`);
});

// --- CAMPAIGNS ---
app.get('/api/campaigns', (req,res)=> res.json({ok:true, campaigns}));
app.get('/api/status', (req,res)=> res.json({ok:true, job:sendJob, contactsCount:contacts.length, subscribed:contacts.filter(c=>c.status==='subscribed').length, unsubCount:unsubscribed.size}));

app.post('/api/campaigns', async (req,res)=>{
  const {subject, html, fromName} = req.body;
  if(!smtpConfig) return res.json({ok:false, error:'Connect SMTP first'});
  if(!subject||!html) return res.json({ok:false, error:'Subject + content required'});
  const camp = {id:Date.now(), subject, html, fromName:fromName||smtpConfig.fromName, createdAt:new Date().toISOString(), status:'draft', sent:0, failed:0, total:0};
  campaigns.push(camp);
  res.json({ok:true, campaign:camp});
});

// SEND - with throttle + pause/stop + unsubscribe footer
app.post('/api/send/:id', async (req,res)=>{
  const camp = campaigns.find(c=>c.id==req.params.id);
  if(!camp) return res.json({ok:false, error:'Campaign not found'});
  if(!smtpConfig) return res.json({ok:false, error:'Connect SMTP first'});
  if(sendJob.active) return res.json({ok:false, error:'Another send is running. Pause/Stop it first.'});

  const targets = contacts.filter(c=>c.status==='subscribed');
  if(!targets.length) return res.json({ok:false, error:'No subscribed contacts'});

  sendJob = {active:true, paused:false, total:targets.length, sent:0, failed:0, logs:[], campaignId:camp.id};
  camp.status='sending'; camp.total=targets.length;
  log(`Started campaign "${camp.subject}" to ${targets.length} subscribed contacts`);
  res.json({ok:true, message:`Sending started to ${targets.length} contacts`});

  // Run in background
  (async()=>{
    const transporter = nodemailer.createTransport({
      host:smtpConfig.host, port:smtpConfig.port, secure:smtpConfig.secure,
      auth:{user:smtpConfig.user, pass:smtpConfig.pass},
      pool:true, maxConnections:2, rateLimit:2 // ~2/sec = safe, respects provider limits
    });
    for(let i=0;i<targets.length;i++){
      if(!sendJob.active) break;
      while(sendJob.paused){ await new Promise(r=>setTimeout(r,500)); if(!sendJob.active) break; }
      if(!sendJob.active) break;
      const c = targets[i];
      try{
        const unsubLink = `http://localhost:3000/unsubscribe?email=${encodeURIComponent(c.email)}`;
        const finalHtml = camp.html + `<br><br><hr><p style="font-size:12px;color:#888">You received this because you opted in to Kojo Mailer Services.<br><a href="${unsubLink}">Unsubscribe</a> • Kojo Mailer Services, Lagos, Nigeria</p>`;
        await transporter.sendMail({
          from: `"${camp.fromName}" <${smtpConfig.fromEmail}>`,
          to: c.email,
          subject: camp.subject,
          html: finalHtml
        });
        sendJob.sent++; camp.sent++;
        log(`✅ Sent to ${c.email}`);
      }catch(e){
        sendJob.failed++; camp.failed++;
        log(`❌ Failed ${c.email}: ${e.message}`);
      }
      await new Promise(r=>setTimeout(r,500)); // throttle
    }
    camp.status = sendJob.active ? 'completed' : 'stopped';
    sendJob.active=false; sendJob.paused=false;
    log(`Finished: ${sendJob.sent} sent, ${sendJob.failed} failed`);
  })();
});

app.post('/api/send/pause', (req,res)=>{ sendJob.paused=true; log('Paused'); res.json({ok:true}); });
app.post('/api/send/resume', (req,res)=>{ sendJob.paused=false; log('Resumed'); res.json({ok:true}); });
app.post('/api/send/stop', (req,res)=>{ sendJob.active=false; log('Stopped by user'); res.json({ok:true}); });

app.listen(3000, ()=> console.log('Kojo Mailer Services running on http://localhost:3000'));
