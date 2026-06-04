const express = require('express');
const cors = require('cors');
const Mailgun = require('mailgun.js');
const formData = require('form-data');
const path = require('path');

const app = express();
app.use(cors({ origin: '*', methods: ['GET', 'POST', 'OPTIONS'], allowedHeaders: ['Content-Type', 'Authorization'] }));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Serve the portal HTML from same folder
app.use(express.static(path.join(__dirname, 'public')));

// =====================
// IN-MEMORY STORE
// =====================
const store = {
  opens: [], clicks: [], bounces: [],
  complaints: [], unsubscribes: [],
  dnc: [], deliveries: []
};

// =====================
// HEALTH CHECK
// =====================
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    message: 'Zevitech Email Server is running',
    version: '2.0',
    timestamp: new Date().toISOString(),
    stats: {
      totalDeliveries: store.deliveries.length,
      totalOpens: store.opens.length,
      totalBounces: store.bounces.length,
      dncCount: store.dnc.length
    }
  });
});

// =====================
// ROOT — SERVE PORTAL
// =====================
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// =====================
// SEND EMAILS
// =====================
app.post('/send-emails', async (req, res) => {
  const { apiKey, domain, fromEmail, fromName, replyTo, contacts, subject, body } = req.body;

  if (!apiKey || !domain) {
    return res.status(400).json({ error: 'Missing API key or domain', sent: 0, failed: 0 });
  }
  if (!contacts || !contacts.length) {
    return res.status(400).json({ error: 'No contacts provided', sent: 0, failed: 0 });
  }

  const mailgun = new Mailgun(formData);
  const mg = mailgun.client({ username: 'api', key: apiKey });

  let sent = 0, failed = 0;
  const errors = [], results = [];

  for (const contact of contacts) {
    // Skip DNC
    if (store.dnc.find(d => d.email === contact.email)) {
      failed++;
      errors.push({ email: contact.email, error: 'In DNC list' });
      continue;
    }

    // Personalize subject and body
    let pSubject = subject || '';
    let pBody = body || '';
    const keys = Object.keys(contact);  
    for (let i = 0; i < keys.length; i++) {
      const re = new RegExp('{{' + keys[i] + '}}', 'g');
      pSubject = pSubject.replace(re, contact[keys[i]] || '');
      pBody = pBody.replace(re, contact[keys[i]] || '');
    }

    // Unsubscribe footer
    pBody += '\n\n---\nTo unsubscribe reply with UNSUBSCRIBE in the subject line.\nZevitech | zevitech.com';

    const msgData = {
      from: (fromName ? fromName + ' <' + fromEmail + '>' : fromEmail),
      to: contact.email,
      subject: pSubject,
      text: pBody,
      html: pBody.replace(/\n/g, '<br>'),
      'o:tracking': 'yes',
      'o:tracking-clicks': 'yes',
      'o:tracking-opens': 'yes'
    };
    if (replyTo) msgData['h:Reply-To'] = replyTo;

    try {
      const result = await mg.messages.create(domain, msgData);
      sent++;
      const rec = {
        email: contact.email,
        name: contact.first_name || contact.company_name || '',
        campaign: contact.campaign || '',
        domain,
        messageId: result.id || '',
        timestamp: new Date().toISOString(),
        status: 'sent'
      };
      store.deliveries.push(rec);
      results.push(rec);
      // Small delay to avoid rate limits
      await new Promise(r => setTimeout(r, 50));
    } catch (err) {
      failed++;
      const rec = {
        email: contact.email,
        name: contact.first_name || contact.company_name || '',
        campaign: contact.campaign || '',
        domain,
        error: err.message || 'Send failed',
        timestamp: new Date().toISOString(),
        status: 'failed'
      };
      store.deliveries.push(rec);
      errors.push(rec);
    }
  }

  if (store.deliveries.length > 10000) store.deliveries = store.deliveries.slice(-10000);
  res.json({ sent, failed, errors, results });
});

// =====================
// MAILGUN WEBHOOK
// =====================
app.post('/webhooks/mailgun', (req, res) => {
  try {
    const payload = req.body;
    const eventData = payload['event-data'] || payload;
    const event = eventData.event || payload.event;
    const recipient = eventData.recipient || payload.recipient || '';
    const timestamp = new Date().toISOString();
    const messageId = (eventData.message && eventData.message.headers && eventData.message.headers['message-id']) || '';

    switch (event) {
      case 'opened':
        store.opens.push({ email: recipient, timestamp, messageId, userAgent: eventData['user-agent'] || '' });
        if (store.opens.length > 5000) store.opens = store.opens.slice(-5000);
        console.log('OPEN:', recipient);
        break;
      case 'clicked':
        store.clicks.push({ email: recipient, url: eventData.url || '', timestamp, messageId });
        if (store.clicks.length > 5000) store.clicks = store.clicks.slice(-5000);
        console.log('CLICK:', recipient);
        break;
      case 'bounced':
      case 'failed':
        store.bounces.push({ email: recipient, reason: eventData.reason || eventData.description || '', severity: eventData.severity || 'unknown', timestamp });
        if (store.bounces.length > 5000) store.bounces = store.bounces.slice(-5000);
        if (eventData.severity === 'permanent' || event === 'bounced') {
          if (!store.dnc.find(d => d.email === recipient)) {
            store.dnc.push({ email: recipient, reason: 'Hard bounce', addedDate: timestamp });
            console.log('DNC (bounce):', recipient);
          }
        }
        break;
      case 'complained':
        store.complaints.push({ email: recipient, timestamp });
        if (store.complaints.length > 1000) store.complaints = store.complaints.slice(-1000);
        if (!store.dnc.find(d => d.email === recipient)) {
          store.dnc.push({ email: recipient, reason: 'Spam complaint', addedDate: timestamp });
          console.log('DNC (complaint):', recipient);
        }
        break;
      case 'unsubscribed':
        store.unsubscribes.push({ email: recipient, timestamp });
        if (store.unsubscribes.length > 5000) store.unsubscribes = store.unsubscribes.slice(-5000);
        if (!store.dnc.find(d => d.email === recipient)) {
          store.dnc.push({ email: recipient, reason: 'Unsubscribed', addedDate: timestamp });
          console.log('DNC (unsub):', recipient);
        }
        break;
    }
    res.status(200).json({ status: 'ok' });
  } catch (e) {
    console.error('Webhook error:', e.message);
    res.status(200).json({ status: 'ok' });
  }
});

// =====================
// GET EVENTS
// =====================
app.get('/events', (req, res) => {
  res.json({
    opens: store.opens.slice(-500),
    clicks: store.clicks.slice(-500),
    bounces: store.bounces.slice(-500),
    complaints: store.complaints.slice(-100),
    unsubscribes: store.unsubscribes.slice(-500),
    deliveries: store.deliveries.slice(-1000),
    stats: {
      totalOpens: store.opens.length,
      totalClicks: store.clicks.length,
      totalBounces: store.bounces.length,
      totalComplaints: store.complaints.length,
      totalDeliveries: store.deliveries.filter(d => d.status === 'sent').length,
      totalFailed: store.deliveries.filter(d => d.status === 'failed').length
    }
  });
});

// =====================
// DNC
// =====================
app.get('/dnc', (req, res) => res.json(store.dnc));

app.post('/dnc/add', (req, res) => {
  const { email, reason } = req.body;
  if (!email) return res.status(400).json({ error: 'Email required' });
  if (!store.dnc.find(d => d.email === email)) {
    store.dnc.push({ email, reason: reason || 'Manual', addedDate: new Date().toISOString() });
  }
  res.json({ success: true, total: store.dnc.length });
});

app.post('/dnc/remove', (req, res) => {
  const { email } = req.body;
  store.dnc = store.dnc.filter(d => d.email !== email);
  res.json({ success: true, total: store.dnc.length });
});

app.get('/dnc/check', (req, res) => {
  const { email } = req.query;
  res.json({ blocked: !!store.dnc.find(d => d.email === email) });
});

// =====================
// START
// =====================
const PORT = process.env.PORT || 3002;
app.listen(PORT, () => {
  console.log('Zevitech Email Server v2.0 running on port ' + PORT);
  console.log('Portal: /');
  console.log('Health: /health');
  console.log('Send:   POST /send-emails');
  console.log('Webhook: POST /webhooks/mailgun');
  console.log('Events: GET /events');
});
