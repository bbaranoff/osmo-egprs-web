'use strict';
const os = require('os');
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { spawn, exec, execFile, execFileSync } = require('child_process');

function execAsync(cmd, timeoutMs) {
  timeoutMs = timeoutMs || 5000;
  return new Promise(function(resolve, reject) {
    exec(cmd, { timeout: timeoutMs, encoding: 'utf-8' }, function(err, stdout) {
      if (err) reject(err);
      else resolve((stdout || '').trim());
    });
  });
}
const { WebSocketServer, WebSocket } = require('ws');

// ─── Config ──────────────────────────────────────────────────
const PORT       = parseInt(process.env.HTTP_PORT || '80');
const GSMTAP_UDP = parseInt(process.env.GSMTAP_PORT || '4729');
// La 4G : srsENB envoie chaque PDU MAC (donc RRC et NAS) en UDP au format
// « mac-lte-framed » (enb.conf [pcap] mac_net_enable, client_port). tshark le
// reconnait par heuristique (mac_lte_udp). LTE_MAC_PORT=0 pour s'en passer.
const LTE_MAC_UDP = parseInt(process.env.LTE_MAC_PORT || '5847');
const PREFIX     = process.env.CONTAINER_PREFIX || 'osmo-operator-';
const POLL_MS    = parseInt(process.env.POLL_INTERVAL || '4000');
const VERBOSE    = process.argv.indexOf('--verbose') >= 0;
const PCAP_PATH  = process.env.PCAP_PATH || '/tmp/capture.pcap';
const PULSE_SERVER  = process.env.PULSE_SERVER || 'unix:/var/run/pulse/native';
const AUDIO_SOURCE  = process.env.AUDIO_SOURCE || 'gsm_audio.monitor';
const AUDIO_BITRATE = process.env.AUDIO_BITRATE || '32k';

const VTY_PORTS = {
  bsc: 4242, msc: 4254, hlr: 4258, mgw: 4243, stp: 4239,
  bts: 4241, ggsn: 4260, sgsn: 4245, pcu: 4240, bbs: 4248,
};
// The mobiles: MS X (the Calypso instance X of the bench, or a MS on fake_trx
// or virtphy started by start.sh --ms-only X) has its VTY on 4247 + 100 * (X - 1):
// bb1 4247, bb2 4347, ... bb8 4947. bbs (4248) is the MS#2 of the side-car
// fake_trx, when the bench is started with --sidecar.
for (var _ms = 1; _ms <= 8; _ms++) VTY_PORTS['bb' + _ms] = 4247 + 100 * (_ms - 1);

const VTY_RETRY_MAX   = 3;
const VTY_RETRY_DELAY = 2000;

// ─── Native (no-docker) mode ─────────────────────────────────
const NATIVE        = (process.env.OSMO_NATIVE !== '0'); // natif par defaut (opt-out OSMO_NATIVE=0)
const OP_IDS        = (process.env.OSMO_OP_IDS || '1').split(',')
                        .map(function(s){ return parseInt(s, 10); })
                        .filter(function(n){ return !isNaN(n); });
const NETNS_PREFIX  = process.env.OSMO_NETNS_PREFIX || '';
function vtyProc(container, port, ip, id) {
  if (NATIVE) {
    if (NETNS_PREFIX) return { bin: 'ip', args: ['netns','exec', NETNS_PREFIX + id, 'telnet', ip, String(port)] };
    return { bin: 'telnet', args: [ip, String(port)] };
  }
  return { bin: 'docker', args: ['exec','-i', container, 'telnet', ip, String(port)] };
}
function shCmd(container, id, inner) {
  if (NATIVE) {
    if (NETNS_PREFIX) return 'ip netns exec ' + NETNS_PREFIX + id + ' bash -c "' + inner + '"';
    return 'bash -c "' + inner + '"';
  }
  return ' bash -c "' + inner + '"';
}


function log()  { var a = Array.prototype.slice.call(arguments); console.log.apply(console, ['[' + new Date().toISOString() + ']'].concat(a)); }
function dbg()  { if (VERBOSE) { var a = Array.prototype.slice.call(arguments); console.log.apply(console, ['[DBG]'].concat(a)); } }

// ─── Types de message Call Control (GSM 04.08 §10.4) ─────────
// Repli en hex si inconnu : mieux vaut « CC 0x2b » qu'une case vide, qui ne
// distingue pas « type absent » de « type non reconnu ».
const CC_MSG = {
  1:'ALERTING', 2:'CALL PROCEEDING', 3:'PROGRESS', 4:'CC-ESTABLISHMENT',
  5:'SETUP', 6:'CC-EST CONFIRMED', 7:'CONNECT', 8:'CALL CONFIRMED',
  9:'START CC', 11:'RECALL', 14:'EMERGENCY SETUP', 15:'CONNECT ACK',
  16:'USER INFORMATION', 23:'MODIFY REJECT', 24:'MODIFY', 31:'MODIFY COMPLETE',
  37:'DISCONNECT', 42:'RELEASE COMPLETE', 45:'RELEASE', 49:'STOP DTMF',
  50:'STOP DTMF ACK', 52:'STATUS ENQUIRY', 53:'START DTMF', 54:'START DTMF ACK',
  55:'START DTMF REJECT', 58:'CONGESTION CONTROL', 61:'NOTIFY', 62:'STATUS',
  25:'HOLD', 26:'HOLD ACK', 27:'HOLD REJECT',
  28:'RETRIEVE', 29:'RETRIEVE ACK', 30:'RETRIEVE REJECT',
};
// Type de trame LAPDm : I / S / U, puis le sous-type quand il existe.
const LAPDM_S = { 0:'RR', 1:'RNR', 2:'REJ' };
const LAPDM_U = { 0:'UI', 3:'DM', 7:'SABM', 8:'DISC', 12:'UA' };

// ─── Types de message RR utiles (GSM 04.08) ──────────────────
// Valeurs relevees sur le pcap du 12/08. On ne mappe QUE ce qui merite d'etre
// distingue a l'oeil dans un tableau qui defile ; le reste garde son hexa.
const RR_MSG = {
  0x0d:'CHANNEL RELEASE', 0x21:'PAGING REQ 1', 0x29:'ASSIGNMENT COMPLETE',
  0x2e:'ASSIGNMENT CMD',  0x2f:'ASSIGNMENT FAIL', 0x3f:'IMM ASS',
  0x39:'IMM ASS EXT',     0x3a:'IMM ASS REJECT',  0x15:'MEAS REPORT',
  0x06:'SYS INFO 5ter',   0x1d:'SI5', 0x1e:'SI6',
};

// ─── GSMTAP Channel Type Map ─────────────────────────────────
// [2026-11-25] Table refaite sur gsmtap.h (GSMTAP_CHANNEL_*) : l'ancienne etait
// decalee - un CC CONNECT sur TCH/F (9) s'affichait « PACCH », un SDCCH/8 (8)
// « TCH/H ». Le bit 0x80 dit « canal associe » : c'est le SACCH du canal.
const GSMTAP_CHAN = {
  0:'', 1:'BCCH', 2:'CCCH', 3:'RACH', 4:'AGCH', 5:'PCH', 6:'SDCCH', 7:'SDCCH4', 8:'SDCCH8',
  9:'TCH/F', 10:'TCH/H', 11:'PACCH', 12:'CBCH52', 13:'PDTCH', 14:'PTCCH', 15:'CBCH51',
  16:'VOICE/F', 17:'VOICE/H',
};
// Le nom du canal d'une trame GSMTAP. `signalisation` : la trame porte du LAPDm
// (donc de la signalisation) - sur un TCH, c'est le FACCH qui la transporte.
function gsmtapChan(v, signalisation) {
  if (v === undefined || v === '') return '';
  var n = parseInt(v);                       // « 9 » comme « 0x09 »
  if (isNaN(n)) return String(v);
  var base = n & 0x7f, nom = GSMTAP_CHAN[base];
  if (nom === undefined) nom = 'CH' + base;
  if (n & 0x80) return nom ? 'SACCH (' + nom + ')' : 'SACCH';
  if (signalisation && base === 9)  return 'FACCH/F';
  if (signalisation && base === 10) return 'FACCH/H';
  return nom;
}

// ─── State ───────────────────────────────────────────────────
var operators         = {};
var activeOpIds       = [];
var packetIdGlobal    = 0;
var tsharkActiveClients = 0;
var clients           = new Set();

// ─── Docker Discovery ────────────────────────────────────────
function discoverOperators() {
  if (NATIVE) return Promise.resolve(OP_IDS.slice());
  return execAsync(
    'docker ps --filter "name=' + PREFIX + '" --format "{{.Names}}"', 5000
  ).then(function(raw) {
    if (!raw) return [];
    var seen = {};
    var ids = [];
    raw.split('\n').forEach(function(n) {
      var m = n.match(new RegExp(PREFIX + '(\\d+)'));
      if (m) {
        var id = parseInt(m[1]);
        if (!seen[id]) { seen[id] = true; ids.push(id); }
      }
    });
    return ids.sort(function(a,b){ return a-b; });
  }).catch(function() { return activeOpIds; });
}

// ─── VTY via docker exec telnet ──────────────────────────────
function dockerExecVty(container, port, commands, ip) {
  var targetIp = ip || '127.0.0.1';
  return new Promise(function(resolve, reject) {
    var output = '';
    var done = false;
    var timeout = setTimeout(function(){ finish(); }, 8000);

    var vc = vtyProc(container, port, targetIp, String(container).replace(PREFIX, ''));
    var proc = spawn(vc.bin, vc.args, { stdio: ['pipe','pipe','pipe'] });

    proc.stdout.on('data', function(d) { output += d.toString(); });
    proc.stderr.on('data', function(d) { output += d.toString(); });
    proc.on('error', function(err) { clearTimeout(timeout); reject(err); });
    proc.on('close', function() { finish(); });

    function finish() {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      resolve(output);
    }

    setTimeout(function() {
      commands.forEach(function(cmd) { proc.stdin.write(cmd + '\r\n'); });
      setTimeout(function() {
        proc.stdin.write('exit\r\n');
        proc.stdin.end();
      }, commands.length * 300 + 500);
    }, 600);
  });
}

// ─── VTY Polling ─────────────────────────────────────────────
function pollOperator(id) {
  var container = PREFIX + id;
  var op = operators[id] || { id: id, online: false, components: {}, mobiles: [] };

  var runningProbe = NATIVE
    ? execAsync(shCmd(container, id, 'ss -tln 2>/dev/null | grep -q :' + VTY_PORTS.bsc + ' && echo true || echo false'), 3000)
    : execAsync('docker inspect -f \'{{.State.Running}}\' ' + container + ' 2>/dev/null', 3000);
  return runningProbe.then(function(running) {
    if (running !== 'true') { op.online = false; operators[id] = op; return; }
    op.online = true;
    op.lastPoll = Date.now();

    return Promise.allSettled([
      // BSC → BTS info
      dockerExecVty(container, VTY_PORTS.bsc, ['enable', 'show bts']).then(function(raw) {
        // 'show bts' liste TOUTES les BTS (hybride : bts0 QEMU + bts1 faketrx).
        var list = [];
        var re = /BTS (\d+) is of ([\w-]+) type in band (\w+), has CI (\d+) LAC (\d+), BSIC (\d+)[^]*?and (\d+) TRX([^]*?)(?=BTS \d+ is of|$)/g;
        var m;
        while ((m = re.exec(raw)) !== null) {
          var arf = m[8].match(/ARFCNs?:\s*(\d+)/);
          list.push({
            nr: parseInt(m[1], 10), type: m[2], band: m[3],
            ci: parseInt(m[4], 10), lac: parseInt(m[5], 10), bsic: parseInt(m[6], 10),
            trx_count: parseInt(m[7], 10), arfcn: arf ? parseInt(arf[1], 10) : undefined,
          });
        }
        op.components.btsList = list;
        op.components.bts = list[0] || {};   // compat
      }).catch(function(e) { dbg('Poll BSC op' + id + ':', e.message); }),

      // MSC → subscribers
      dockerExecVty(container, VTY_PORTS.msc, ['enable', 'show subscriber cache']).then(function(raw) {
        op.mobiles = [];
        raw.split('\n').forEach(function(line) {
          var mm = line.match(/(\d{15})/);
          if (mm) op.mobiles.push({ imsi: mm[1], raw: line.trim() });
        });
      }).catch(function(e) { dbg('Poll MSC op' + id + ':', e.message); }),

      // SMS relay check
      execAsync(
        shCmd(container, id, 'ss -tlnp 2>/dev/null | grep :7890 | wc -l'), 3000
      ).then(function(raw) {
        op.smsRelayUp = parseInt(raw) > 0;
      }).catch(function() { op.smsRelayUp = false; }),
    ]);
  }).catch(function() {
    op.online = false;
  }).then(function() {
    operators[id] = op;
  });
}

var pollLock = false;
function pollAll() {
  if (pollLock) { dbg('pollAll skipped'); return; }
  pollLock = true;
  discoverOperators().then(function(ids) {
    activeOpIds = ids;
    Object.keys(operators).map(Number).forEach(function(id) {
      if (ids.indexOf(id) < 0) delete operators[id];
    });
    return Promise.allSettled(ids.map(function(id) { return pollOperator(id); }));
  }).then(function() {
    var stateMsg = JSON.stringify({
      type: 'state',
      data: { operators: operators, activeOpIds: activeOpIds },
      ts: Date.now()
    });
    clients.forEach(function(c) {
      if (c.ws.readyState === WebSocket.OPEN) c.ws.send(stateMsg);
    });
  }).catch(function(e) { dbg('pollAll error:', e.message); })
    .then(function() { pollLock = false; });
}

// ─── Interactive VTY Session ──────────────────────────────────
function VtySession(ws, key, container, port, component, opId, ip) {
  this.ws        = ws;
  this.key       = key;
  this.container = container;
  this.port      = port;
  this.component = component;
  this.opId      = opId;
  this.ip        = ip || '127.0.0.1';
  this.proc      = null;
  this.alive     = false;
  this.retries   = 0;
  this._connect();
}
VtySession.prototype._connect = function() {
  var self = this;
  var vc = vtyProc(this.container, this.port, this.ip, this.opId);
  log('VTY open: ' + vc.bin + ' ' + vc.args.join(' ') + ' (attempt ' + (this.retries + 1) + ')');

  this.proc = spawn(vc.bin, vc.args, { stdio: ['pipe','pipe','pipe'] });

  this.alive = true;
  var gotData = false;

  this.proc.stdout.on('data', function(d) {
    gotData = true;
    self._send('vty_data', { key: self.key, data: d.toString() });
  });
  this.proc.stderr.on('data', function(d) {
    var str = d.toString();
    if (str.indexOf('Connection refused') >= 0 || str.indexOf('Unable to connect') >= 0) {
      self.alive = false;
      if (self.retries < VTY_RETRY_MAX) {
        self.retries++;
        self._send('vty_data', { key: self.key, data: '\r\n--- connection refused, retry ' + self.retries + '/' + VTY_RETRY_MAX + ' ---\r\n' });
        setTimeout(function() { self._connect(); }, VTY_RETRY_DELAY);
        return;
      }
    }
    self._send('vty_data', { key: self.key, data: str });
  });
  this.proc.on('close', function(code) {
    if (!gotData && self.retries < VTY_RETRY_MAX) {
      self.retries++;
      self._send('vty_data', { key: self.key, data: '\r\n--- session closed (code ' + code + '), retry ' + self.retries + '/' + VTY_RETRY_MAX + ' ---\r\n' });
      setTimeout(function() { self._connect(); }, VTY_RETRY_DELAY);
      return;
    }
    self.alive = false;
    self._send('vty_data', { key: self.key, data: '\r\n--- session closed (code ' + code + ') ---\r\n' });
    self._send('vty_disconnected', { key: self.key });
  });
  this.proc.on('error', function(err) {
    self.alive = false;
    self._send('vty_error', { key: self.key, msg: err.message });
  });

  setTimeout(function() { if (self.alive) self.write('enable'); }, 1000);
  this._send('vty_connected', { key: this.key, opId: this.opId, component: this.component, port: this.port, retry: this.retries });
};
VtySession.prototype.write = function(cmd) {
  if (this.alive && this.proc && this.proc.stdin.writable)
    this.proc.stdin.write(cmd + '\r\n');
};
VtySession.prototype.writeRaw = function(s) {
  if (this.alive && this.proc && this.proc.stdin.writable) this.proc.stdin.write(s);
};
// Complétion VTY osmocom : '?' liste les options. telnet (stdin = pipe) est en
// mode LIGNE → il faut un newline pour flusher. osmocom traite le '?' char-par-char
// (affiche la liste + redessine le partiel) ; le '\r\n' qui suit n'exécute que le
// partiel (souvent incomplet → "% Command incomplete", inoffensif), et la ligne
// VTY est remise à zéro → pas de duplication au prochain Enter du client.
VtySession.prototype.complete = function(partial) {
  this.write((partial || '') + '?');
};
VtySession.prototype.close = function() {
  if (this.proc) {
    try { this.proc.stdin.write('exit\r\n'); } catch(e) {}
    var p = this.proc;
    setTimeout(function() { try { p.kill('SIGTERM'); } catch(e) {} }, 500);
    this.alive = false;
  }
};
VtySession.prototype._send = function(type, data) {
  if (this.ws.readyState === WebSocket.OPEN)
    this.ws.send(JSON.stringify({ type: type, data: data, ts: Date.now() }));
};

function VtySessionManager(ws) {
  this.ws       = ws;
  this.sessions = {};
}
VtySessionManager.prototype.connect = function(opId, component, ip) {
  var key = opId + '-' + component;
  if (this.sessions[key]) { this.sessions[key].close(); delete this.sessions[key]; }
  var port = VTY_PORTS[component];
  if (!port) { this._send('vty_error', { key: key, msg: 'Unknown component: ' + component }); return; }
  this.sessions[key] = new VtySession(this.ws, key, PREFIX + opId, port, component, opId, ip);
};
VtySessionManager.prototype.exec = function(key, cmd) {
  var s = this.sessions[key];
  if (!s || !s.alive) { this._send('vty_error', { key: key, msg: 'Session not connected' }); return; }
  s.write(cmd);
};
VtySessionManager.prototype.complete = function(key, partial) {
  var s = this.sessions[key];
  if (s && s.alive) s.complete(partial);
};
VtySessionManager.prototype.disconnect = function(key) {
  var s = this.sessions[key];
  if (s) { s.close(); delete this.sessions[key]; }
  this._send('vty_disconnected', { key: key });
};
VtySessionManager.prototype.closeAll = function() {
  var self = this;
  Object.keys(this.sessions).forEach(function(k) { self.sessions[k].close(); });
  this.sessions = {};
};
VtySessionManager.prototype._send = function(type, data) {
  if (this.ws.readyState === WebSocket.OPEN)
    this.ws.send(JSON.stringify({ type: type, data: data, ts: Date.now() }));
};

// ─── tshark Capture ──────────────────────────────────────────
// -T fields : stream live léger
// -w PCAP_PATH : pcap simultané pour dissection/hex on-demand
function TsharkSession(ws, clientId) {
  this.ws       = ws;
  this.clientId = clientId;
  this.proc     = null;
  this.running  = false;
  this.buf      = '';
  this.capIface = null;
  this.dedupSet = {};
  // [2026-11-25] UN PCAP PAR CLIENT. Tous ecrivaient /tmp/capture.pcap : deux
  // clients (le tableau de bord et une appli, ou deux applis) s'ecrasaient, les
  // captures s'arretaient (« tshark stopped (code 0) ») et la dissection d'une
  // trame lisait le fichier d'un autre. Supprime a l'arret de la session.
  this.pcap = PCAP_PATH.replace(/\.pcap$/, '') + '-' + String(clientId).replace(/[^A-Za-z0-9_-]/g, '') + '.pcap';
}
TsharkSession.prototype.start = function() {
  if (this.running) return;
  log('tshark start for client ' + this.clientId);

  var DOCKER_GW_IP  = process.env.DOCKER_GW_IP || '172.20.0.1';
  var ENV_CAP_IFACE = process.env.CAP_IFACE || '';

  function findIfaceByIp(ip) {
    var nets = os.networkInterfaces();
    var found = null;
    Object.keys(nets).forEach(function(iface) {
      (nets[iface] || []).forEach(function(addr) {
        if (addr.family === 'IPv4' && addr.address === ip) found = iface;
      });
    });
    return found;
  }

  if (ENV_CAP_IFACE) {
    this.capIface = ENV_CAP_IFACE;
    log('CAP_IFACE forcé: ' + ENV_CAP_IFACE);
  } else {
    var gwIface = findIfaceByIp(DOCKER_GW_IP);
    if (gwIface) { this.capIface = gwIface; log('Interface auto depuis GW ' + DOCKER_GW_IP + ': ' + gwIface); }
    else          { this.capIface = 'lo';   log('GW ' + DOCKER_GW_IP + ' non trouvée, fallback "lo"'); }
  }

  var FILTER = 'udp port ' + GSMTAP_UDP + (LTE_MAC_UDP ? ' or udp port ' + LTE_MAC_UDP : '') + ' or sctp';
  var args = [
    '-i', this.capIface,
  ];
  // -p (no promiscuous) seulement si ce n'est pas "any"
  if (this.capIface !== 'lo') args.push('-p');
  args = args.concat([
    '-f', FILTER,
    '-d', 'udp.port==' + GSMTAP_UDP + ',gsmtap',
    '--enable-heuristic', 'mac_lte_udp',
    // Écriture pcap simultanée pour dissection on-demand
    '-w', this.pcap, '-P',
    '-T', 'fields',
    '-E', 'header=n',
    '-E', 'separator=\t',
    '-E', 'occurrence=f',
    '-E', 'quote=n',
    '-e', 'frame.number',
    '-e', 'frame.time_epoch',
    '-e', 'ip.src',
    '-e', 'ip.dst',
    '-e', 'frame.len',
    '-e', '_ws.col.Protocol',
    '-e', '_ws.col.Info',
    '-e', 'gsmtap.arfcn',
    '-e', 'gsmtap.uplink',
    '-e', 'gsmtap.chan_type',
    '-e', 'gsmtap.ts',
    '-e', 'gsmtap.frame_nr',
    '-e', 'sctp.srcport',
    '-e', 'sctp.dstport',
    '-e', 'frame.protocols',
    // [2026-08-12] LAPDm + CC. Les trames etaient DEJA capturees (mesure :
    // 70 LAPDm et 29 DTAP dans /tmp/capture.pcap) et deja etiquetees LAPDm/DTAP
    // par displayProto — mais sans aucun detail : impossible de distinguer une
    // SABM d'un RR, ni un CC Setup d'un CC Disconnect, autrement qu'en lisant
    // la colonne Info a l'oeil.
    // ⚠️ CES CHAMPS SONT APPENDUS A LA FIN, jamais inseres : parseLine() indexe
    // f[0..14] en dur. Toute insertion au milieu decalerait tout en silence.
    '-e', 'lapdm.sapi',                 // f[15]
    '-e', 'lapdm.cr',                   // f[16]
    '-e', 'lapdm.control.ftype',        // f[17]
    '-e', 'lapdm.control.s_ftype',      // f[18]
    '-e', 'lapdm.control.u_modifier_cmd', // f[19]
    '-e', 'lapdm.control.n_r',          // f[20]
    '-e', 'lapdm.control.n_s',          // f[21]
    '-e', 'gsm_a.dtap.msg_cc_type',     // f[22]
    '-e', 'gsm_a.dtap.msg_mm_type',     // f[23]
    '-e', 'gsm_a.dtap.msg_rr_type',     // f[24]
    '-e', 'gsm_a.dtap.msg_sms_type',    // f[25]
    // IMMEDIATE ASSIGNMENT : porte par gsm_a.ccch mais type dans msg_rr_type
    // (0x3f). Ce qu'on veut lire dessus, c'est le slot assigne et le TA ORDONNE
    // — c'est la premiere valeur de TA de tout l'appel, et la boucle TA de la
    // BTS part de la.
    '-e', 'gsm_a.rr.timeslot',          // f[26]
    '-e', 'gsm_a.rr.timing_adv',        // f[27]
    '-e', 'gsm_a.rr.ra',                // f[28]
    // [2026-11-25] La 4G, toujours EN FIN de liste (parseLine indexe en dur).
    '-e', 'mac-lte.rnti',               // f[29]
    '-e', 'mac-lte.sfn',                // f[30]
    '-e', 'mac-lte.subframe',           // f[31]
    '-e', 'mac-lte.direction',          // f[32]  0 = montant, 1 = descendant
    '-l', '-n',
  ]);

  log('tshark args: ' + args.join(' '));
  this.proc    = spawn('tshark', args, { stdio: ['ignore','pipe','pipe'] });
  this.running = true;
  this.buf     = '';
  this.dedupSet = {};

  var self = this;

  this.proc.stdout.on('data', function(chunk) {
    self.buf += chunk.toString();
    var nl;
    while ((nl = self.buf.indexOf('\n')) !== -1) {
      var line = self.buf.substring(0, nl);
      self.buf = self.buf.substring(nl + 1);
      if (!line.trim()) continue;
      var pkt = self.parseLine(line);
      if (pkt) self.sendToClient('packet', pkt);
    }
  });
  this.proc.stderr.on('data', function(d) {
    var msg = d.toString().trim();
    if (msg) log('tshark stderr [' + self.clientId + ']: ' + msg);
  });
  this.proc.on('close', function(code) {
    log('tshark [' + self.clientId + '] stopped (code ' + code + ')');
    if (self.running) { self.running = false; tsharkActiveClients--; broadcastTsharkStatus(); }
    self.sendToClient('tshark_stopped', { code: code });
  });
  this.proc.on('error', function(err) {
    log('tshark [' + self.clientId + '] error: ' + err.message);
    if (self.running) { self.running = false; tsharkActiveClients--; broadcastTsharkStatus(); }
    self.sendToClient('tshark_error', { msg: err.message });
  });

  tsharkActiveClients++;
  broadcastTsharkStatus();
};

TsharkSession.prototype.stop = function() {
  if (this.proc) {
    try { this.proc.kill('SIGINT'); } catch(e) {}
    var p = this.proc;
    setTimeout(function() { try { p.kill('SIGTERM'); } catch(e) {} }, 500);
    this.proc = null;
  }
  if (this.running) {
    this.running = false;
    if (tsharkActiveClients > 0) tsharkActiveClients--;
    broadcastTsharkStatus();
  }
};

// Hex dump on-demand depuis le pcap
// Lit le pcap de façon sûre : copie dans un tmp avant de le lire
// pour éviter les conflits avec tshark qui écrit en live.
function safePcapRead(pcap, args, cb) {
  if (!fs.existsSync(pcap)) { cb(new Error('pcap absent'), ''); return; }
  var tmp = pcap + '.snap.' + Date.now();
  execFile('cp', [pcap, tmp], function(cerr) {
    if (cerr) { cb(cerr, ''); return; }
    // Remplacer -r <pcap> par -r tmp dans les args
    var a = args.map(function(x) { return x === pcap ? tmp : x; });
    execFile('tshark', a, { maxBuffer: 4 * 1024 * 1024 }, function(err, stdout, stderr) {
      fs.unlink(tmp, function() {});
      cb(err, stdout || '', stderr || '');
    });
  });
}

TsharkSession.prototype.fetchHex = function(frameNum) {
  var self = this;
  safePcapRead(self.pcap, ['-r', self.pcap, '-Y', 'frame.number == ' + frameNum, '-x'],
    function(err, stdout) {
      var hex = '';
      if (!err && stdout) {
        stdout.split('\n').forEach(function(line) {
          var m = line.match(/^\s*[0-9a-f]{4}\s+((?:[0-9a-f]{2}\s+)+)/i);
          if (m) hex += m[1].replace(/\s+/g, '');
        });
      }
      self.sendToClient('packet_hex', { frameNum: frameNum, hex: hex });
    }
  );
};

TsharkSession.prototype.fetchDissect = function(frameNum) {
  var self = this;
  if (!fs.existsSync(self.pcap)) {
    log('[DISSECT] pcap absent:', self.pcap);
    self.sendToClient('packet_dissect', { frameNum: frameNum, layers: null });
    return;
  }
  log('[DISSECT] frame ' + frameNum);
  safePcapRead(self.pcap, [
    '-r', self.pcap,
    '-Y', 'frame.number == ' + frameNum,
    '-T', 'json',
    '-2',          // two-pass analysis → dissection complète, gsm_sms exposé au premier niveau
    '-d', 'udp.port==' + GSMTAP_UDP + ',gsmtap',
    '--enable-heuristic', 'mac_lte_udp',
    '-n',
  ], function(err, stdout, stderr) {
    if (stderr && stderr.trim()) dbg('[DISSECT stderr]', stderr.trim());
    if (err || !stdout || !stdout.trim()) {
      log('[DISSECT] erreur:', err && err.message);
      self.sendToClient('packet_dissect', { frameNum: frameNum, layers: null });
      return;
    }
    self._parseDissect(frameNum, stdout);
  });
};

TsharkSession.prototype._parseDissect = function(frameNum, stdout) {
  var self = this;
  try {
    var arr = JSON.parse(stdout);
    if (!arr || !arr.length || !arr[0]._source) {
      self.sendToClient('packet_dissect', { frameNum: frameNum, layers: null });
      return;
    }
    var raw = arr[0]._source.layers;
    log('[DISSECT] frame ' + frameNum + ' keys:', Object.keys(raw).join(', '));

    // Debug: dump gsm_a.rp pour comprendre la structure réelle
    if (raw['gsm_a.rp']) {
      log('[DISSECT] gsm_a.rp keys:', JSON.stringify(Object.keys(raw['gsm_a.rp'])));
      // Chercher les _tree
      Object.keys(raw['gsm_a.rp']).forEach(function(k) {
        if (k.endsWith('_tree') && typeof raw['gsm_a.rp'][k] === 'object') {
          log('[DISSECT] gsm_a.rp.' + k + ' keys:', JSON.stringify(Object.keys(raw['gsm_a.rp'][k])));
        }
      });
    }

    // Approche directe : scanner toutes les clés du JSON à plat
    // et regrouper les champs par préfixe de protocole connu
    var KNOWN_PROTOS = ['gsm_sms', 'rtp', 'rtcp', 'diameter', 'gtpv1', 'gtpv2', 'map', 'isup', 'sccp', 'm3ua'];
    var found = flatScanProtos(raw, KNOWN_PROTOS);
    Object.keys(found).forEach(function(proto) {
      if (!raw[proto]) {
        raw[proto] = found[proto];
        log('[DISSECT] flatScan hoist:', proto, '(' + Object.keys(found[proto]).length + ' champs)');
      }
    });

    log('[DISSECT] final keys:', Object.keys(raw).join(', '));
    var layers = reorderLayers(raw);
    self.sendToClient('packet_dissect', { frameNum: frameNum, layers: layers });
  } catch(e) {
    log('[DISSECT] parse error:', e.message);
    self.sendToClient('packet_dissect', { frameNum: frameNum, layers: null });
  }
};

// Scan récursif à plat : trouve toutes les clés commençant par un proto connu
// et les regroupe dans un objet {proto: {clé: valeur}}
function flatScanProtos(obj, protos) {
  var result = {};
  function scan(o) {
    if (typeof o !== 'object' || o === null || Array.isArray(o)) return;
    Object.keys(o).forEach(function(k) {
      var v = o[k];
      // Vérifier si k correspond à un proto connu (k === proto ou k commence par proto + '.')
      protos.forEach(function(proto) {
        if (k === proto || k.startsWith(proto + '.') || k.startsWith(proto + '_')) {
          if (!result[proto]) result[proto] = {};
          result[proto][k] = v;
        }
      });
      // Récurser
      if (typeof v === 'object' && v !== null && !Array.isArray(v)) scan(v);
    });
  }
  scan(obj);
  return result;
}

// Réordonne : frame en premier, puis ordre de frame.protocols,
// puis sous-protocoles extraits des _tree (gsm_sms, etc.), puis le reste.
function reorderLayers(raw) {
  if (!raw) return raw;
  var frame     = raw['frame'] || {};
  var protosStr = frame['frame.protocols'] || '';
  var protoOrder = protosStr.split(':').filter(function(p) {
    return p && p !== 'ethertype' && p !== 'llc';
  });

  var ordered = {};
  var seen    = {};

  // frame en premier
  if (raw['frame']) { ordered['frame'] = raw['frame']; seen['frame'] = true; }

  // Couches dans l'ordre de frame.protocols
  protoOrder.forEach(function(proto) {
    if (seen[proto] || raw[proto] === undefined) return;
    ordered[proto] = raw[proto];
    seen[proto] = true;
  });

  // Reste des couches de premier niveau (non couvertes par protocols)
  Object.keys(raw).forEach(function(k) {
    if (!seen[k]) { ordered[k] = raw[k]; seen[k] = true; }
  });

  // Hisser les sous-protocoles nichés dans les _tree
  // ex: gsm_a.rp → gsm_a.rp_tree → gsm_sms
  var hoisted = {};
  hoistFromTrees(raw, hoisted, seen);
  Object.keys(hoisted).forEach(function(k) {
    ordered[k] = hoisted[k];
  });

  return ordered;
}

// Parcourt récursivement tous les _tree pour trouver des objets-protocoles
// (objet dont toutes les clés partagent le même préfixe court, ex: "gsm_sms")
function hoistFromTrees(obj, hoisted, seen) {
  if (typeof obj !== 'object' || obj === null) return;
  Object.keys(obj).forEach(function(k) {
    var v = obj[k];
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return;

    if (k.endsWith('_tree')) {
      // Chercher des sous-protocoles directs dans ce _tree
      Object.keys(v).forEach(function(sk) {
        var sv = v[sk];
        if (typeof sv !== 'object' || sv === null || Array.isArray(sv)) return;
        if (sk.endsWith('_raw') || sk.endsWith('_tree')) return;
        // C'est un sous-protocole si ses clés partagent le préfixe sk
        var skPfx = sk.replace(/\./g, '_');
        var subKeys = Object.keys(sv).filter(function(x){ return !x.endsWith('_raw'); });
        if (subKeys.length === 0) return;
        var looksLikeProto = subKeys.every(function(x) {
          return x.startsWith(skPfx) || x.startsWith(sk) || x.endsWith('_tree');
        });
        if (looksLikeProto && !seen[sk]) {
          seen[sk] = true;
          hoisted[sk] = sv;
          log('[HOIST]', sk, '(' + subKeys.length + ' champs)');
        }
      });
      // Récurser dans le _tree
      hoistFromTrees(v, hoisted, seen);
    } else if (!k.endsWith('_raw')) {
      // Récurser dans les sous-objets normaux
      hoistFromTrees(v, hoisted, seen);
    }
  });
}

TsharkSession.prototype.parseLine = function(line) {
  var f = line.split('\t');
  if (f.length < 7) return null;

  var protos  = f[14] || '';
  var isGsmtap = protos.indexOf('gsmtap') >= 0;
  var isGsmSms  = protos.indexOf('gsm_sms') >= 0 ||
                  (protos.indexOf('gsm_a.rp') >= 0 && (f[6]||'').indexOf('(SMS)') >= 0) ||
                  (f[6]||'').indexOf('SMS-DELIVER') >= 0 ||
                  (f[6]||'').indexOf('SMS-SUBMIT') >= 0;
  var isRpData  = protos.indexOf('gsm_a.rp') >= 0;
  var isSctp    = protos.indexOf('sctp') >= 0 || protos.indexOf('m3ua') >= 0;
  var isLteMac  = protos.indexOf('mac-lte') >= 0;
  if (!isGsmtap && !isSctp && !isLteMac) return null;

  var info = (f[6] || '').trim();
  var BLACKLIST = ['TRX Clock Ind', 'clock jitter', 'GSM clock', 'elapsed_fn'];
  for (var i = 0; i < BLACKLIST.length; i++) { if (info.indexOf(BLACKLIST[i]) >= 0) return null; }

  // Dedup (même paquet sur veth + bridge)
  var now    = Date.now();
  var tsMs   = Math.round(parseFloat(f[1]) * 1000);
  // 4G : deux PDU de meme taille dans les memes 100 ms sont deux trames (SFN.SF les distingue)
  var dkey   = f[2] + '|' + f[3] + '|' + f[4] + '|' + Math.round(tsMs / 100) + (isLteMac ? '|' + f[30] + '.' + f[31] : '');
  var dset   = this.dedupSet;
  Object.keys(dset).forEach(function(k) { if (now > dset[k]) delete dset[k]; });
  if (dset[dkey]) return null;
  dset[dkey] = now + 300;

  var src = f[2] || '';
  var dst = f[3] || '';

  // Dériver le protocole affiché depuis frame.protocols plutôt que _ws.col.Protocol
  // pour que "sms" dans le filtre UI matche bien les SMS
  var displayProto = f[5] || '';
  if      (isGsmSms)                           displayProto = 'GSM_SMS';
  else if (isRpData && info.indexOf('RP-DATA') >= 0) displayProto = 'GSM_SMS';
  else if (protos.indexOf('gsm_a.dtap') >= 0)  displayProto = 'DTAP';
  else if (protos.indexOf('lapdm') >= 0)       displayProto = 'LAPDm';
  else if (protos.indexOf('gsmtap') >= 0)      displayProto = 'GSMTAP';
  // La 4G : la couche la plus haute donne le nom (NAS dans RRC dans MAC).
  var isLte = protos.indexOf('mac-lte') >= 0;
  if (isLte) {
    if      (protos.indexOf('nas-eps') >= 0) displayProto = 'NAS-EPS';
    else if (protos.indexOf('lte_rrc') >= 0) displayProto = 'LTE RRC';
    else                                     displayProto = 'MAC-LTE';
    // Le bourrage MAC (une trame par sous-trame des qu'il y a de la data)
    // noierait tout : on ne garde que ce qui porte un message.
    if (displayProto === 'MAC-LTE' && /Padding:remainder/.test(info) && !/RAR|Timing Advance|Contention/.test(info)) return null;
  }

  var pkt = {
    id:        ++packetIdGlobal,
    frameNum:  parseInt(f[0])  || 0,
    ts:        parseFloat(f[1]) || 0,
    src: src, dst: dst,
    protocol:  displayProto,
    length:    parseInt(f[4])  || 0,
    info:      info,
    arfcn: '', uplink: false, channel: '', timeslot: '', fn: '',
    layers: null,
    opLabel: '—', direction: '',
    l2: '', cc: '', rr: '', l3: '',
  };
  if (isLte) {
    pkt.rat = 'lte';
    pkt.opLabel = '4G';
    if (f[29] !== undefined && f[29] !== '') pkt.rnti = '0x' + parseInt(f[29]).toString(16);
    if (f[30] !== undefined && f[30] !== '') pkt.sfn = f[30] + (f[31] !== undefined && f[31] !== '' ? '.' + f[31] : '');
    if (f[32] !== undefined && f[32] !== '') { pkt.uplink = parseInt(f[32]) === 0; pkt.direction = pkt.uplink ? 'UL' : 'DL'; }
  }

  // ── Detail LAPDm / CC (2026-08-12) ──────────────────────────────────────
  // f[15..25], appendus en fin de liste tshark. Champs absents = chaine vide :
  // on ne fabrique rien, une case vide veut dire « pas cette couche ».
  var sapi = f[15], ftype = f[17], sftype = f[18], umod = f[19];
  if (sapi !== undefined && sapi !== '') {
    var t = '';
    // ⚠️ tshark rend ces champs en HEXA (« 0x03 »), pas en decimal — verifie sur
    // le pcap. `parseInt` gere le prefixe 0x, mais une comparaison de CHAINE a
    // '2' ne matche jamais : c'est le piege corrige ici.
    // Format du champ de controle LAPDm (GSM 04.06) : I=0x00, S=0x01, U=0x03.
    var nf = parseInt(ftype);
    if      (nf === 3 && umod   !== '' && umod   !== undefined) t = LAPDM_U[parseInt(umod)]   || ('U 0x' + parseInt(umod).toString(16));
    else if (nf === 1 && sftype !== '' && sftype !== undefined) t = LAPDM_S[parseInt(sftype)] || ('S 0x' + parseInt(sftype).toString(16));
    else if (nf === 0) {
      t = 'I';
      if (f[21] !== '' && f[21] !== undefined) t += ' N(S)=' + f[21];
      if (f[20] !== '' && f[20] !== undefined) t += ' N(R)=' + f[20];
    }
    pkt.l2 = 'SAPI' + sapi + (t ? ' ' + t : '');
  }
  if (f[22] !== undefined && f[22] !== '') {
    var n = parseInt(f[22]);
    pkt.cc = CC_MSG[n] || ('CC 0x' + n.toString(16));
    pkt.l3 = 'CC';
  } else if (f[23] !== undefined && f[23] !== '') { pkt.l3 = 'MM'; }
  else if (f[25] !== undefined && f[25] !== '') { pkt.l3 = 'SMS'; }
  if (f[24] !== undefined && f[24] !== '') {
    var r = parseInt(f[24]);
    if (!pkt.l3) pkt.l3 = 'RR';
    pkt.rr = RR_MSG[r] || ('RR 0x' + r.toString(16));
    // IMM ASS / ASSIGNMENT CMD : on colle le slot et le TA a cote du nom. Sans
    // eux la ligne dit « une assignation a eu lieu » et rien d'exploitable.
    var det = [];
    if (f[26] !== undefined && f[26] !== '') det.push('TS' + parseInt(f[26]));
    if (f[27] !== undefined && f[27] !== '') det.push('TA' + parseInt(f[27]));
    if (f[28] !== undefined && f[28] !== '') det.push('RA' + parseInt(f[28]));
    if (det.length) pkt.rr += ' ' + det.join(' ');
  }

  if (isGsmtap) {
    pkt.arfcn    = f[7]  || '';
    pkt.uplink   = f[8]  === '1';
    pkt.channel  = gsmtapChan(f[9], protos.indexOf('lapdm') >= 0);
    pkt.timeslot = f[10] || '';
    pkt.fn       = f[11] || '';
    pkt.direction = pkt.uplink ? 'UL' : 'DL';
    var arfcn = parseInt(pkt.arfcn);
    var opNum = Math.floor((arfcn - 514) / 2) + 1;
    pkt.opLabel = (opNum >= 1 && opNum <= 24) ? 'OP' + opNum : 'A' + arfcn;
  } else if (isSctp) {
    pkt.sctpPorts = (f[12] || '') + ' → ' + (f[13] || '');
    function ipToOp(ip) {
      var mm = ip && ip.match(/^172\.20\.0\.(\d+)$/);
      if (mm) { var n = parseInt(mm[1]); if (n >= 11) return 'OP' + (n - 10); }
      // Loopback convention 127.0.<opId>.x
      var ml = ip && ip.match(/^127\.0\.(\d+)\.\d+$/);
      if (ml && parseInt(ml[1]) > 0) return 'OP' + ml[1];
      return '';
    }
    var sOp = ipToOp(src), dOp = ipToOp(dst);
    if (sOp && dOp)      { pkt.opLabel = sOp + '/' + dOp; pkt.direction = sOp + '→' + dOp; }
    else if (sOp)        { pkt.opLabel = sOp; pkt.direction = 'UL'; }
    else if (dOp)        { pkt.opLabel = dOp; pkt.direction = 'DL'; }
  }

  return pkt;
};

TsharkSession.prototype.sendToClient = function(type, data) {
  if (this.ws.readyState === WebSocket.OPEN)
    this.ws.send(JSON.stringify({ type: type, data: data, ts: Date.now() }));
};

function broadcastTsharkStatus() {
  var msg = JSON.stringify({
    type: 'tshark_status',
    data: { active: tsharkActiveClients > 0, clientCount: tsharkActiveClients },
    ts: Date.now()
  });
  clients.forEach(function(c) {
    if (c.ws.readyState === WebSocket.OPEN) c.ws.send(msg);
  });
}

// ─── Audio bridge : parec gsm_audio.monitor | ffmpeg mp3, flux PARTAGÉ (refcount) ──
// gsm_audio.monitor = monitor du null-sink où gapk écrit TOUT l'audio des appels.
// Un seul parec|ffmpeg pour tous les clients ; lazy-start au 1er GET /audio, kill à 0.
function AudioBridge() { this.parec = null; this.ffmpeg = null; this.running = false; this.clients = new Set(); }
AudioBridge.prototype._start = function() {
  if (this.running) return;
  log('audio bridge start (' + AUDIO_SOURCE + ' @ ' + PULSE_SERVER + ')');
  this.running = true;
  var self = this;
  var env = Object.assign({}, process.env, { PULSE_SERVER: PULSE_SERVER });
  this.parec = spawn('parec', ['-d', AUDIO_SOURCE, '--format=s16le', '--rate=8000', '--channels=1'],
                     { env: env, stdio: ['ignore', 'pipe', 'pipe'] });
  this.ffmpeg = spawn('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error',
                      '-f', 's16le', '-ar', '8000', '-ac', '1', '-i', 'pipe:0',
                      '-c:a', 'libmp3lame', '-b:a', AUDIO_BITRATE, '-ar', '44100', '-ac', '1',
                      '-fflags', '+nobuffer', '-flush_packets', '1', '-f', 'mp3', 'pipe:1'],
                     { stdio: ['pipe', 'pipe', 'pipe'] });
  this.parec.stdout.pipe(this.ffmpeg.stdin);
  this.ffmpeg.stdin.on('error', function(e) { dbg('ffmpeg stdin: ' + e.message); });
  this.parec.stdout.on('error', function(e) { dbg('parec stdout: ' + e.message); });
  this.ffmpeg.stdout.on('data', function(chunk) {
    self.clients.forEach(function(res) { try { res.write(chunk); } catch (e) {} });
  });
  this.parec.stderr.on('data', function(d) { var m = d.toString().trim(); if (m) dbg('parec: ' + m); });
  this.ffmpeg.stderr.on('data', function(d) { var m = d.toString().trim(); if (m) dbg('ffmpeg: ' + m); });
  function onExit(who) { return function(code) {
    log('audio ' + who + ' exit (' + code + ')');
    if (self.running) { self.running = false; self._hardKill();
      if (self.clients.size > 0) setTimeout(function() { if (self.clients.size > 0) self._start(); }, 1000); }
  }; }
  this.parec.on('close', onExit('parec')); this.ffmpeg.on('close', onExit('ffmpeg'));
  this.parec.on('error', function(e) { log('audio parec error: ' + e.message); });
  this.ffmpeg.on('error', function(e) { log('audio ffmpeg error: ' + e.message); });
};
AudioBridge.prototype._hardKill = function() {
  var procs = [this.parec, this.ffmpeg]; this.parec = null; this.ffmpeg = null;
  procs.forEach(function(p) { if (!p) return; try { p.kill('SIGINT'); } catch (e) {}
    setTimeout(function() { try { p.kill('SIGKILL'); } catch (e) {} }, 1000); });
};
AudioBridge.prototype._stop = function() { if (!this.running) return; log('audio bridge stop'); this.running = false; this._hardKill(); };
AudioBridge.prototype.pipeToClient = function(res) {
  var self = this; this.clients.add(res); if (!this.running) this._start();
  function detach() { if (!self.clients.has(res)) return; self.clients.delete(res); if (self.clients.size === 0) self._stop(); }
  res.on('close', detach); res.on('error', detach);
};
var audioBridge = new AudioBridge();

// ─── Mic bridge : navigateur → pacat → sink gsm_mic (ce que les mobiles captent) ──
// Le conteneur n'a pas de capture reelle ; sans ce pont, gsm_in ne voit que du
// silence (cf. /etc/asound.conf : gsm_in -> gsm_mic.monitor, pose pour ouvrir la
// boucle audio). Le navigateur envoie du PCM s16le 8 kHz mono en trames
// WebSocket BINAIRES ; on le rejoue tel quel dans gsm_mic.
//
// TROIS PANNES VECUES, TROIS CONTRE-MESURES ICI. Elles ont toutes en commun de
// ne RIEN afficher a l'utilisateur, qui voit « Micro ON » et n'a aucune voix.
//
//  (1) LE DEBIT NE PROUVE RIEN. Le 2026-08-12, ce pont a transporte 49 400 o en
//      3 s -- exactement la bonne cadence -- et QUE DES ZEROS : le navigateur
//      capturait une entree fantome. Un compteur d'octets est structurellement
//      aveugle a cette panne. On compte donc les octets NON NULS et la CRETE, et
//      on les renvoie au client (mic_stat) : « ca debite » et « ca porte du
//      signal » deviennent deux verdicts distincts.
//
//  (2) pacat MEURT EN SILENCE. `pacat -d <sink absent>` sort en rc=1
//      (« Stream error: No such entity ») -- mesure. Or le sink disparait pour
//      de vrai : lib/audio.sh fait `pkill -x pulseaudio`, et son dedoublonnage
//      decharge des module-null-sink. L'ancien code se contentait de journaliser
//      la fermeture : le bouton restait rouge et le navigateur poussait dans le
//      vide. On verifie le sink AVANT, on relance, et on PREVIENT le client.
//
//  (3) DEUX HORLOGES, AUCUN RESYNC. Le producteur est la carte son du poste
//      client, le consommateur le pulse du conteneur ; rien ne les accorde.
//      `stdin.write` tamponnait sans borne dans Node -> la latence montait tout
//      au long de l'appel sur une machine dont l'horloge micro est rapide
//      (« ca marche sur ce PC, la voix arrive en retard sur l'autre »). On borne
//      l'arriere et on jette au-dela, en comptant les rejets.
const MIC_SINK        = process.env.MIC_SINK || 'gsm_mic';
const MIC_LATENCY_MS  = parseInt(process.env.MIC_LATENCY_MSEC || '60');
// s16le 8 kHz mono = 16 octets par milliseconde. Toute la comptabilite de ce
// pont est en millisecondes d'audio, jamais en octets bruts.
const MIC_BYTES_PER_MS = 16;
const MIC_MAX_BACKLOG  = MIC_BYTES_PER_MS * parseInt(process.env.MIC_MAX_BACKLOG_MSEC || '240');
const MIC_MAX_RESPAWN  = parseInt(process.env.MIC_MAX_RESPAWN || '3');
const MIC_STAT_MS      = 1000;

function MicBridge() {
  this.pacat = null; this.owner = null; this.ws = null;
  this.stopping = false; this.respawns = 0;
  this.timer = null; this.healthTimer = null; this.statTimer = null;
  this._resetStats(); this.totalBytes = 0;
}
MicBridge.prototype._resetStats = function() {
  this.bytes = 0; this.nonzero = 0; this.peak = 0; this.dropped = 0;
};

// Le sink existe-t-il MAINTENANT ? pacat ne le dirait qu'apres coup, sur stderr,
// et start() aurait deja repondu « on ». 200 ms de pactl valent mieux qu'un
// bouton rouge menteur. En cas de doute (pactl muet/absent) on laisse passer :
// c'est pacat qui tranchera, et sa mort est desormais rapportee.
MicBridge.prototype._sinkPresent = function() {
  try {
    var out = execFileSync('pactl', ['list', 'short', 'sinks'],
                           { env: Object.assign({}, process.env, { PULSE_SERVER: PULSE_SERVER }),
                             timeout: 2000, encoding: 'utf-8' });
    return out.split('\n').some(function(l) { return l.split('\t')[1] === MIC_SINK; });
  } catch (e) { dbg('mic sink check: ' + e.message); return true; }
};

MicBridge.prototype._notify = function(on, reason, ws) {
  var target = ws || this.ws;
  if (!target || target.readyState !== WebSocket.OPEN) return;
  try {
    target.send(JSON.stringify({ type: 'mic_state', data: { on: on, reason: reason || '' }, ts: Date.now() }));
  } catch (e) {}
};

MicBridge.prototype._spawn = function() {
  var self = this;
  var env = Object.assign({}, process.env, { PULSE_SERVER: PULSE_SERVER });
  // --latency-msec bas : on veut de la conversation, pas du confort de buffer.
  var p = spawn('pacat', ['--playback', '-d', MIC_SINK, '--format=s16le',
                          '--rate=8000', '--channels=1', '--latency-msec=' + MIC_LATENCY_MS,
                          '--client-name=web-mic'],
                { env: env, stdio: ['pipe', 'ignore', 'pipe'] });
  this.pacat = p;
  p.stdin.on('error', function(e) { dbg('mic pacat stdin: ' + e.message); });
  p.stderr.on('data', function(d) { var m = d.toString().trim(); if (m) log('mic pacat: ' + m); });
  p.on('error', function(e) { log('mic pacat error: ' + e.message); });
  p.on('close', function(code) {
    if (self.pacat !== p) return;                 // deja remplace : rien a dire
    self.pacat = null;
    self._onDeath(code);
  });
  // Un flux qui tient 5 s est un flux sain : on rearme le credit de relances,
  // sinon une seule panne tardive epuiserait le compteur d'une session entiere.
  clearTimeout(this.healthTimer);
  this.healthTimer = setTimeout(function() { self.respawns = 0; }, 5000);
  return p;
};

MicBridge.prototype._onDeath = function(code) {
  var self = this;
  if (this.stopping || !this.owner) return;       // arret demande : normal
  log('mic bridge : pacat termine (' + code + ') — ' + this._statLine());
  if (this.respawns < MIC_MAX_RESPAWN) {
    this.respawns++;
    log('mic bridge : relance ' + this.respawns + '/' + MIC_MAX_RESPAWN + ' dans 500 ms');
    clearTimeout(this.timer);
    this.timer = setTimeout(function() { if (self.owner) self._spawn(); }, 500);
    return;
  }
  var who = this.ws;
  var reason = 'pacat s\'est arrete ' + (this.respawns + 1) + ' fois — sink « ' + MIC_SINK
             + ' » absent, ou PulseAudio du conteneur redemarre.';
  log('mic bridge : abandon — ' + reason);
  this._teardown();
  this._notify(false, reason, who);
};

MicBridge.prototype._statLine = function() {
  var ms = Math.round(this.bytes / MIC_BYTES_PER_MS);
  return this.bytes + ' o (' + ms + ' ms), ' + this.nonzero + ' non nuls, crete '
       + this.peak + ', ' + this.dropped + ' o jetes';
};

MicBridge.prototype._teardown = function() {
  clearTimeout(this.timer); clearTimeout(this.healthTimer);
  clearInterval(this.statTimer);
  this.timer = this.healthTimer = this.statTimer = null;
  this.owner = null; this.ws = null; this.stopping = false; this.respawns = 0;
};

// Renvoie { on, reason } : « on:true » ne veut plus dire « spawn tente », il veut
// dire « le sink existe et pacat a demarre ».
MicBridge.prototype.start = function(clientId, ws) {
  if (this.pacat && this.owner !== clientId)
    return { on: false, reason: 'un autre client tient deja le micro' };
  if (this.pacat) return { on: true, reason: '' };
  if (!this._sinkPresent()) {
    var r = 'sink « ' + MIC_SINK + ' » absent du PulseAudio du conteneur '
          + '(pactl list short sinks — attendu : gsm_audio ET gsm_mic).';
    log('mic bridge REFUSE : ' + r);
    return { on: false, reason: r };
  }
  // Une relance pouvait etre EN ATTENTE (pacat mort il y a moins de 500 ms) :
  // sans ce clearTimeout, elle se declenche apres notre _spawn() et lance un
  // SECOND pacat, dont le premier devient un orphelin qu'on ne nourrit plus.
  clearTimeout(this.timer); this.timer = null;
  this.owner = clientId; this.ws = ws; this.stopping = false; this.respawns = 0;
  this._resetStats(); this.totalBytes = 0;
  this._spawn();
  var self = this;
  clearInterval(this.statTimer);
  this.statTimer = setInterval(function() { self._pushStat(); }, MIC_STAT_MS);
  log('mic bridge start -> sink ' + MIC_SINK + ' (client ' + clientId + ')');
  return { on: true, reason: '' };
};

// Une fenetre d'une seconde, remise a zero a chaque envoi : le client affiche un
// etat INSTANTANE, pas un cumul depuis le debut (un cumul masque une panne qui
// survient en cours d'appel — c'est la regle « jamais de taux depuis un
// compteur cumulatif »).
MicBridge.prototype._pushStat = function() {
  if (!this.owner) return;
  var ms = Math.round(this.bytes / MIC_BYTES_PER_MS);
  this._notifyStat({ ms: ms, nonzero: this.nonzero, peak: this.peak,
                     droppedMs: Math.round(this.dropped / MIC_BYTES_PER_MS),
                     backlogMs: this.pacat && this.pacat.stdin
                                ? Math.round(this.pacat.stdin.writableLength / MIC_BYTES_PER_MS) : 0 });
  if (ms > 0 && this.nonzero === 0)
    log('mic bridge : ' + ms + ' ms recus, TOUS A ZERO — micro coupe ou entree fantome cote navigateur');
  this._resetStats();
};
MicBridge.prototype._notifyStat = function(data) {
  if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
  try { this.ws.send(JSON.stringify({ type: 'mic_stat', data: data, ts: Date.now() })); } catch (e) {}
};

MicBridge.prototype.write = function(buf, clientId) {
  if (!this.pacat || this.owner !== clientId) return;
  // Mesure AVANT tout rejet : on veut savoir si le navigateur envoie du signal,
  // meme quand le conteneur n'arrive pas a le consommer.
  this.bytes += buf.length; this.totalBytes += buf.length;
  for (var i = 0; i + 1 < buf.length; i += 2) {
    var v = buf.readInt16LE(i);
    if (v !== 0) this.nonzero++;
    var a = v < 0 ? -v : v;
    if (a > this.peak) this.peak = a;
  }
  // Garde-fou d'horloge : au-dela de MIC_MAX_BACKLOG_MSEC d'arriere, la trame
  // arriverait de toute facon trop tard pour une conversation. On la jette.
  var st = this.pacat.stdin;
  if (st.writableLength > MIC_MAX_BACKLOG) { this.dropped += buf.length; return; }
  try { st.write(buf); } catch (e) { dbg('mic write: ' + e.message); }
};

MicBridge.prototype.stop = function(clientId) {
  if (!this.owner || this.owner !== clientId) return;
  log('mic bridge stop (client ' + clientId + ', ' + this.totalBytes + ' o transmis)');
  this.stopping = true;
  var p = this.pacat; this.pacat = null;
  if (p) {
    try { p.stdin.end(); } catch (e) {}
    setTimeout(function() { try { p.kill('SIGKILL'); } catch (e) {} }, 500);
  }
  this._teardown();
};
var micBridge = new MicBridge();

// ─── HTTP Server ─────────────────────────────────────────────
const MIME = {
  '.html':'text/html', '.js':'application/javascript', '.css':'text/css',
  '.json':'application/json', '.svg':'image/svg+xml', '.png':'image/png',
  '.woff2':'font/woff2', '.woff':'font/woff',
};
const webDir = path.join(__dirname, 'web');

// ─── FFT natif (Welch PSD) ───────────────────────────────────
// Port direct de fft-web/fft_web.py en JS pur : lit les sources I/Q complex64
// (cfile en tail, ou FIFO live O_RDWR|O_NONBLOCK), calcule la PSD Welch
// (fenêtre Hanning, NSEG_MAX segments moyennés), et renvoie le même JSON que
// l'ancien backend Python. Aucune dépendance externe — le dashboard sert les
// deux spectres MS/BTS nativement dans son onglet « 📡 FFT ».
const FFT_RATE     = parseFloat(process.env.RATE || '1083333');   // Fs natif = 26e6/24
const FFT_NSAMP    = parseInt(process.env.NSAMP    || '262144', 10);
const FFT_NFFT     = parseInt(process.env.NFFT     || '4096', 10);   // doit être une puissance de 2
// DEUX LISSAGES, ET ILS NE COUTENT PAS PAREIL.
// Welch moyenne en FREQUENCE : le cout est lineaire en segments (chacun est une
// FFT de NFFT points), paye a CHAQUE requete. La moyenne exponentielle, elle,
// lisse en TEMPS pour un cout d'une addition par point. Depuis qu'on
// rafraichit trois fois plus vite, monter les segments a 32 revenait a payer
// six fois le calcul d'avant pour un resultat que la constante de temps donne
// presque gratuitement. On revient donc a 16, et c'est FFT_AVG_TAU_MS qui tient
// la douceur.
const FFT_NSEG_MAX = parseInt(process.env.NSEG_MAX || '16', 10);

/* [2026-08-09] RENDU DES WATERFALLS PILOTE PAR LE SERVEUR.
 * Palette, plage dynamique, zoom et sens etaient figes dans chaque page : trois
 * fichiers a editer et un rechargement pour essayer une variante. Ils vivent ici,
 * voyagent dans /psd (que les pages interrogent deja en continu) et se changent
 * A CHAUD via /fftcfg?palette=..&dr=..&zoom=..&dir=..
 * Au lancement : FFT_PALETTE, FFT_DR, FFT_ZOOM, FFT_WF_DIR. */
var FFT_PALETTE = String(process.env.FFT_PALETTE || 'turbo').toLowerCase();
var FFT_DR      = parseFloat(process.env.FFT_DR || '40');            // dB sous le max
var FFT_WF_DIR  = String(process.env.FFT_WF_DIR || 'down').toLowerCase();  // down = neuve EN HAUT
/* ZOOM : 1 = bande complete. 4 = quart central. Le rognage est fait ICI : les
 * points ecartes ne sont ni serialises ni transportes, donc zoomer ALLEGE le
 * flux, et l axe reste exact puisqu il est produit avec les donnees. */
var FFT_ZOOM    = Math.max(0.25, Math.min(64, parseFloat(process.env.FFT_ZOOM || '1')));
/* [2026-08-09] FLIP = retournement VERTICAL de la COURBE de spectre (pas de la
 * cascade : celle-la a son propre reglage, wfdir). Les deux etaient confondus
 * sous le mot « a l envers » et j ai corrige six fois le mauvais objet. */
/* [2026-08-09] Defaut REMIS A 0. Le retournement avait ete active pour redresser
 * FFT 3 — mais FFT 3 est une SOUSTRACTION psd(bts)-psd(ms) : son sens se corrige
 * dans le calcul, pas a l affichage. Retourner la courbe mettait a l envers les
 * deux autres FFT, qui elles etaient justes. Le bouton reste, en secours. */
var FFT_FLIP    = String(process.env.FFT_FLIP || '0') === '1';
/* GAIN = hauteur du trace en fraction du cadre. OFS = translation verticale,
 * meme unite. Separes a dessein : monter le gain deforme la cloche, la
 * translater ne fait que la deplacer — deux besoins distincts qu'un seul
 * reglage confondait. Garde-fou : gain+ofs est borne a 0.98 cote page, sinon
 * la crete sort du cadre. */
var FFT_GAIN    = Math.max(0.05, Math.min(0.98, parseFloat(process.env.FFT_GAIN || '0.85')));
var FFT_OFS     = Math.max(0.00, Math.min(0.90, parseFloat(process.env.FFT_OFS  || '0.12')));
const FFT_PALETTES = ['turbo','inferno','magma','viridis','gray'];
function fftCfg(){ return { palette:FFT_PALETTE, dr:FFT_DR, wfdir:FFT_WF_DIR,
                            zoom:FFT_ZOOM, flip:FFT_FLIP, gain:FFT_GAIN, ofs:FFT_OFS,
                            palettes:FFT_PALETTES }; }
const FFT_MAXB     = FFT_NSAMP * 8;                                  // octets gardés (complex64 = 8 o/échantillon)
// [2026-12-04] The ARFCN of the cell, for the spectra: ARFCN / PLAN_ARFCN from start.sh, else the radio
// plan, else 1. The default used to be 514 (the old DCS1800 plan), not the bench's cell.
function arfcnDuBanc() {
  for (const n of ['ARFCN', 'PLAN_ARFCN']) {
    const v = String(process.env[n] || '').trim();
    if (/^\d+$/.test(v)) return v;
  }
  try {
    const m = require('fs').readFileSync('/etc/osmocom/radio-plan.env', 'utf8').match(/^PLAN_ARFCN="?(\d+)"?\s*$/m);
    if (m) return m[1];
  } catch (e) { /* no radio plan */ }
  return '1';
}

const FFT_SRC = {
  // [2026-08-16] MS PASSE SUR UNE FIFO. Un cfile est le mauvais objet pour une
  // vue live : fftReadTail lit la queue d'apres statSync().size, donc tout
  // producteur qui reboucle ou tronque fait s'effondrer la taille et vide la
  // pane. fftReadLive, lui, ouvre la fifo en O_RDWR|O_NONBLOCK (jamais d'EOF),
  // garde un tampon glissant borne, et CREE la fifo si elle manque — la pane
  // fonctionne donc meme avant que le producteur demarre.
  // Pour revenir au cfile (p.ex. shunt_legit avec CALYPSO_SHUNT_IQ_RECORD) :
  //   CFILE_MS=/dev/shm/dsp_iq.cfile
  //
  // [2026-08-29] LA SOURCE MS SUIT ENFIN SON PRODUCTEUR.
  // pont.py ecrit le montant dans /tmp/iq_fft_ms.fifo (PONT_AIRREC_UL_FIFO) et
  // le dit depuis le 16/08 : « la pane lit desormais la FIFO /tmp/iq_fft_ms.fifo ».
  // Cette table, elle, etait restee sur /dev/shm/dsp_iq_fn.cfile - un fichier
  // que le mode pont ne remplit pas. Resultat a l'ecran : une seule FFT vivante
  // au lieu de deux, et celle du MS montrait du bruit de fond a la place du
  // spectre montant. Le pane s'appelait « Calypso DSP shunt legit » alors qu'il
  // n'affichait aucun DSP : le nom designait un producteur qui ne produisait
  // plus rien de ce cote-la.
  ms:  { path: process.env.CFILE_MS  || '/tmp/iq_fft_ms.fifo', arfcn: process.env.ARFCN_MS  || arfcnDuBanc(), label: 'MS — montant (iq_fft_ms.fifo)',
         niveau: 1, sens: 'UL', producteur: 'pont.py --record (PONT_AIRREC_UL_FIFO)',
         aide: 'Les bursts que le mobile emet (ROM du DSP), remodules en GMSK par le pont : ce que la BTS doit recevoir.' },
  bts: { path: process.env.CFILE_BTS || '/tmp/iq_fft.fifo',      arfcn: process.env.ARFCN_BTS || arfcnDuBanc(), label: 'BTS — DL relay LIVE (iq_fft.fifo)',
         niveau: 1, sens: 'DL', producteur: 'pont.py --record (PONT_AIRREC_DL_FIFO)',
         aide: "Les bursts qu'osmo-bts-trx envoie (TRXD), remodules en GMSK par le pont : l'air descendant vu par le mobile." },
  // ── Other levels of the chain (/api/fft/sources tells which exist) ────────
  'dsp-in':  { path: process.env.FIFO_DSP_IN || '/dev/shm/dsp_iq.fifo', arfcn: process.env.ARFCN_MS || arfcnDuBanc(),
               label: "Entree du DSP (dsp_iq.fifo)", niveau: 2, sens: 'DL', live: true,
               // one sample per symbol: the GMSK the BSP hands to the DSP
               rate: 1625000 / 6,
               absent: "pas d'IQ du DSP : c54x_exe recompile avec l'export (bsp_iq_exporter) doit tourner - redemarre le banc",
               producteur: 'c54x_exe, BSP (calypso_bsp.c, bsp_iq_exporter)',
               aide: "L'IQ que le BSP remet au C54x emule, apres modulation GMSK des bits du pont : ce que la ROM demodule reellement." },
};
// The levels of the chain, from the radio relay down to the disk.
const FFT_NIVEAUX = {
  1: { titre: 'Air reconstruit par le pont', aide: 'Les bursts echanges entre osmo-bts-trx et le mobile, remodules en GMSK (OSR 4) par pont.py.' },
  2: { titre: 'Entree du DSP C54x', aide: "L'IQ que le BSP de c54x_exe remet au DSP emule, apres modulation GMSK des bits du pont : la derniere etape avant la ROM." },
};
function fftSources() {
  var now = Date.now();
  return Object.keys(FFT_SRC).map(function (id) {
    var s = FFT_SRC[id], st = null, p = (id === 'ms' || id === 'bts') ? fftPath(id, s) : s.path;
    try { st = fs.statSync(p); } catch (e) {}
    var fifo = st ? st.isFIFO() : false, live = fftState[id];
    var actif = fifo ? !!(live && now - live.last < 3000)
                     : !!(st && st.size > 0 && now - st.mtimeMs < 5000);
    return { id: id, label: s.label, niveau: s.niveau || 0, sens: s.sens || '', producteur: s.producteur || '',
             aide: s.aide || '', chemin: p, present: !!st, fifo: fifo, actif: actif,
             taille: st && !fifo ? st.size : null };
  });
}
var fftState = {};                                                  // src -> { fd, buf:Buffer }

// Logs adossés à chaque spectre (queue brute, ANSI conservé → colorisé côté web).
// MS  : log du mobile osmocom (sous la FFT DSP).   BTS : log grgsm record (au-dessus de la FFT BTS).
// ═══ L'AIGUILLEUR DE JOURNAUX ═══════════════════════════════════════════════
// Chaque entree etait UN chemin fige, et deux d'entre elles designaient des
// fichiers qu'un seul producteur ecrit : si_bridge, qui NE TOURNE PAS en mode
// pont (start-direct.sh pose CALYPSO_SKIP_BRIDGE_PY=1 — « le pont decode »).
// La fenetre affichait donc « log absent (/root/grgsm_clair.raw) » en
// permanence, quel que soit l'onglet, pendant que trois autres journaux
// decrivaient la meme activite juste a cote.
//
// EXISTER NE SUFFIT PAS. Un premier essai retenait le premier chemin present :
// il tombait sur un grgsm_clair.raw de 0 octet laisse par une capture d'il y a
// deux heures, et la fenetre restait vide alors qu'un journal vivant attendait
// juste derriere. On classe donc les candidats :
//     1. non vide ET ecrit recemment  -> c'est celui qu'on veut
//     2. non vide, meme ancien        -> mieux que rien, on le dit
//     3. present mais vide            -> le producteur existe, il n'a rien dit
//     4. absent                       -> on nomme le premier, pour que le
//                                        message designe la source ATTENDUE
// L'ordre DANS la liste garde la priorite a qualite egale : le flux grgsm
// decode d'abord (c'est lui qu'on regarde pendant une capture), les traces du
// pont ensuite, les journaux Osmocom en dernier.
const FFT_LOG_FRESH_MS = parseInt(process.env.FFT_LOG_FRESH_MS || '120000', 10);

// LOG_DIR n'est pas au meme endroit selon le lanceur (/tmp/osmo-nitb/logs,
// /run/user/0/osmo-nitb/logs, /root/calypso/logs...). On sonde, une fois : un
// chemin fige aurait rate le journal vivant sur la moitie des bancs.
function logDirs() {
  var d = [];
  if (process.env.LOG_DIR) d.push(process.env.LOG_DIR);
  d.push('/run/user/0/osmo-nitb/logs', '/tmp/osmo-nitb/logs', '/root/calypso/logs',
         '/var/log/osmocom');
  return d;
}
function inLogDirs(name) { return logDirs().map(function (d) { return d + '/' + name; }); }

const FFT_LOG = {
  ms: (process.env.FFT_LOG_MS ? process.env.FFT_LOG_MS.split(',')
       : ['/root/mobile.log'].concat(inLogDirs('mobile.log'))),
  // Les trois entrees de la MEME fenetre (l'onglet clair/ciph choisit laquelle).
  // Elles partagent la meme file de secours : ce qui compte est qu'un operateur
  // voie TOUJOURS l'activite de la couche basse, meme sans capture grgsm.
  bts: (process.env.FFT_LOG_BTS ? process.env.FFT_LOG_BTS.split(',')
        : ['/root/grgsm_clair.raw'].concat(inLogDirs('grgsm_decode.log'))
            .concat(['/dev/shm/pont.log'], inLogDirs('bts.log'),
                    ['/var/log/osmocom/osmo-bts-trx.log', '/var/log/osmocom/osmo-bsc.log'])),
  bts_clair: (process.env.FFT_LOG_CLAIR ? process.env.FFT_LOG_CLAIR.split(',')
        : ['/root/grgsm_clair.raw'].concat(inLogDirs('grgsm_decode.log'))
            .concat(['/dev/shm/pont.log'], inLogDirs('bts.log'),
                    ['/var/log/osmocom/osmo-bts-trx.log', '/var/log/osmocom/osmo-bsc.log'])),
  bts_ciph: (process.env.FFT_LOG_CIPH ? process.env.FFT_LOG_CIPH.split(',')
        : ['/root/grgsm_ciph.raw'].concat(inLogDirs('grgsm_decode_ciph.log'))
            .concat(['/dev/shm/pont.log'], inLogDirs('bts.log'),
                    ['/var/log/osmocom/osmo-bts-trx.log', '/var/log/osmocom/osmo-bsc.log'])),
};

function logPath(which) {
  var cands = FFT_LOG[which];
  if (!cands || !cands.length) return null;
  var now = Date.now(), vivant = null, plein = null, vide = null;
  for (var i = 0; i < cands.length; i++) {
    var c = (cands[i] || '').trim();
    if (!c) continue;
    var st;
    try { st = fs.statSync(c); } catch (e) { continue; }
    if (!st.isFile()) continue;
    if (st.size > 0) {
      if (!vivant && (now - st.mtimeMs) < FFT_LOG_FRESH_MS) vivant = c;
      if (!plein) plein = c;
    } else if (!vide) vide = c;
  }
  return vivant || plein || vide || (cands[0] || '').trim() || null;
}

const FFT_LOG_BYTES = parseInt(process.env.FFT_LOG_BYTES || '16384', 10);   // queue lue par requête

// FFT itérative radix-2 (Cooley-Tukey), in-place sur re[]/im[] Float64Array.
function makeFFT(n) {
  var levels = Math.round(Math.log2(n));
  if ((1 << levels) !== n) throw new Error('NFFT doit être une puissance de 2');
  var rev = new Uint32Array(n);
  for (var i = 0; i < n; i++) { var x = i, r = 0; for (var j = 0; j < levels; j++) { r = (r << 1) | (x & 1); x >>= 1; } rev[i] = r; }
  var cos = new Float64Array(n >> 1), sin = new Float64Array(n >> 1);
  for (var k = 0; k < (n >> 1); k++) { var a = -2 * Math.PI * k / n; cos[k] = Math.cos(a); sin[k] = Math.sin(a); }
  return function(re, im) {
    for (var i = 0; i < n; i++) { var r = rev[i]; if (r > i) { var t = re[i]; re[i] = re[r]; re[r] = t; t = im[i]; im[i] = im[r]; im[r] = t; } }
    for (var len = 2; len <= n; len <<= 1) {
      var half = len >> 1, step = (n / len) | 0;
      for (var i2 = 0; i2 < n; i2 += len) {
        for (var k2 = 0, tw = 0; k2 < half; k2++, tw += step) {
          var wr = cos[tw], wi = sin[tw];
          var ar = re[i2 + k2 + half], ai = im[i2 + k2 + half];
          var br = ar * wr - ai * wi, bi = ar * wi + ai * wr;
          re[i2 + k2 + half] = re[i2 + k2] - br; im[i2 + k2 + half] = im[i2 + k2] - bi;
          re[i2 + k2] += br; im[i2 + k2] += bi;
        }
      }
    }
  };
}
const fftRun = makeFFT(FFT_NFFT);
const fftHann = new Float64Array(FFT_NFFT);                         // np.hanning(M) = 0.5 - 0.5 cos(2πn/(M-1))
for (let i = 0; i < FFT_NFFT; i++) fftHann[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (FFT_NFFT - 1));

function fftIsFifo(p) {
  try { return fs.statSync(p).isFIFO(); } catch (e) { return p.endsWith('.fifo'); }
}

// Vue Float32 alignée (re,im entrelacés) sur les `n` derniers octets d'un Buffer.
function fftAlignedF32(buf, n) {
  var a = new Uint8Array(n);
  a.set(buf.subarray(buf.length - n));
  return new Float32Array(a.buffer, 0, n >> 2);
}

// ─── Enregistrement continu du flux I/Q, depuis CE lecteur ──────────────────
// rec.js sait deja DECOUPER des tranches dans /root/record.cfile, mais rien ne
// le remplissait depuis le service web : ce fichier n'existe que si pont.py
// tourne avec AIRREC arme. Sans pont, « Record » n'avait aucune matiere et
// rendait « (rien enregistre) » sans dire pourquoi.
//
// On ne peut pas ajouter un SECOND lecteur sur la fifo : deux lecteurs sur un
// tube se PARTAGENT les octets, chacun n'en verrait qu'une partie et le spectre
// se mettrait a trouer. On ecrit donc depuis le lecteur qui draine deja, au
// moment ou il draine : un seul flux, deux destinations.
var iqRec = {};   // src -> { path, fd, bytes, since }
function iqRecTarget(src) {
  return src === 'ms' ? (process.env.PONT_AIRREC_UL_PATH || '/root/record_ul.cfile')
                      : (process.env.PONT_AIRREC_DL_PATH || '/root/record.cfile');
}
function iqRecStart(src, dest) {
  if (iqRec[src]) return iqRecStat(src);
  var p = dest || iqRecTarget(src);
  // 'a' et non 'w' : /root/record.cfile est le fichier dans lequel rec.js pose
  // ses offsets. Le tronquer sous ses pieds invaliderait toute tranche en cours.
  var fd = fs.openSync(p, 'a');
  iqRec[src] = { path: p, fd: fd, bytes: 0, since: Date.now() };
  log('iq-record start : ' + src + ' -> ' + p);
  return iqRecStat(src);
}
function iqRecStop(src) {
  var r = iqRec[src];
  if (!r) return iqRecStat(src);
  try { fs.closeSync(r.fd); } catch (e) {}
  delete iqRec[src];
  log('iq-record stop : ' + src + ' — ' + r.bytes + ' octets dans ' + r.path);
  return { src: src, running: false, path: r.path, bytes: r.bytes };
}
function iqRecStat(src) {
  var r = iqRec[src];
  if (!r) {
    var p = iqRecTarget(src), sz = 0;
    try { sz = fs.statSync(p).size; } catch (e) {}
    return { src: src, running: false, path: p, bytes: 0, fileBytes: sz };
  }
  var secs = (Date.now() - r.since) / 1000;
  return { src: src, running: true, path: r.path, bytes: r.bytes,
           // 8 octets par echantillon complexe (complex64), Fs = FFT_RATE
           seconds: Math.round(secs), samples: Math.floor(r.bytes / 8) };
}

// Au-dela de ce silence, le flux est declare mort plutot que redessine.
const FFT_STALE_MS = parseInt(process.env.FFT_STALE_MS || '3000', 10);

function fftReadLive(src, p) {                                      // FIFO live, jamais d'EOF (O_RDWR), borné à MAXB
  var st = fftState[src];
  // ── LA SOURCE PEUT CHANGER EN COURS DE ROUTE ────────────────────────────
  // fftPath choisit parmi plusieurs candidats : au demarrage du service, la
  // fifo du pont n'existe pas encore et on retombe sur un autre chemin. Le fd
  // etait mis en cache UNE fois, sans memoire du fichier ouvert : quand le pont
  // demarrait ensuite et creait sa fifo, on continuait de lire l'ancienne pour
  // toujours. On rouvre donc des que le chemin resolu change.
  if (st && st.path !== p) {
    try { fs.closeSync(st.fd); } catch (e) {}
    st = null; delete fftState[src];
  }
  if (!st) {
    if (!fs.existsSync(p)) { try { execFileSync('mkfifo', ['-m', '0666', p]); } catch (e) {} }
    var fd = fs.openSync(p, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
    st = { fd: fd, path: p, buf: Buffer.alloc(0), last: Date.now() };
    fftState[src] = st;
  }
  var chunk = Buffer.allocUnsafe(1 << 16);
  var drained = 0;                                                  // borne le drain par appel : sinon une FIFO alimentée
  while (drained < FFT_MAXB) {                                       // en continu ne renvoie jamais EAGAIN -> event loop gele
    var nread;
    try { nread = fs.readSync(st.fd, chunk, 0, chunk.length, null); }
    catch (e) { if (e.code === 'EAGAIN') break; throw e; }
    if (nread <= 0) break;
    drained += nread;
    // Tee vers le disque AVANT le tampon glissant : ce dernier jette les octets
    // les plus anciens, l'enregistrement, lui, doit tout garder.
    var _r = iqRec[src];
    if (_r) {
      try { fs.writeSync(_r.fd, chunk, 0, nread); _r.bytes += nread; }
      catch (e) { log('iq-record : ecriture impossible (' + e.message + ') — arret'); iqRecStop(src); }
    }
    st.buf = Buffer.concat([st.buf, chunk.subarray(0, nread)]);
    if (st.buf.length > FFT_MAXB) st.buf = Buffer.from(st.buf.subarray(st.buf.length - FFT_MAXB));
  }
  // ── UN SPECTRE FIGE EST PIRE QU'UN SPECTRE ABSENT ───────────────────────
  // Le tampon glissant n'est vide par personne : quand le producteur s'arrete
  // (pont tue, AIRREC coupe, capture finie), readSync rend EAGAIN a chaque
  // appel, st.buf garde sa derniere fenetre, et la meme PSD est renvoyee
  // indefiniment. A l'ecran, la pane a l'air vivante - courbe, cascade,
  // libelle - et affiche en realite une image arretee. On a cherche longtemps
  // pourquoi « le spectre ne bouge plus » en soupconnant le navigateur.
  // On date donc la derniere arrivee d'octets, et on le DIT.
  if (drained > 0) st.last = Date.now();
  var mute = Date.now() - st.last;
  if (mute > FFT_STALE_MS) {
    st.buf = Buffer.alloc(0);                                      // pas de rechute sur du vieux
    var e = new Error('flux muet depuis ' + Math.round(mute / 1000) + ' s sur ' + p
                    + ' — aucun producteur (pont arrete ? PONT_AIRREC=0 ?)');
    e.fftMute = true;
    throw e;
  }
  var n = st.buf.length & ~7;                                       // multiple de 8 octets
  if (n < FFT_NFFT * 8) return null;
  return fftAlignedF32(st.buf, n);
}

function fftReadTail(p) {                                           // cfile qui grandit : on lit la queue fraîche
  var sz = fs.statSync(p).size;
  var nbytes = Math.min(sz - (sz % 8), FFT_NSAMP * 8);
  if (nbytes < FFT_NFFT * 8) return null;
  var buf = Buffer.alloc(nbytes);
  var fd = fs.openSync(p, 'r');
  try { fs.readSync(fd, buf, 0, nbytes, sz > nbytes ? sz - nbytes : 0); }
  finally { fs.closeSync(fd); }
  var a = new Uint8Array(nbytes); a.set(buf);
  return new Float32Array(a.buffer, 0, nbytes >> 2);
}

function fftWelch(fl, rate) {                                       // fl: Float32Array [re,im,...] → {freqs,psd} sous-échantillonnés
  rate = rate || FFT_RATE;                                          // per source (the DSP input is at 1 sps)
  var nsamp = fl.length >> 1;
  if (nsamp < FFT_NFFT) return null;
  var nseg = Math.min((nsamp / FFT_NFFT) | 0, FFT_NSEG_MAX);
  var start = nsamp - nseg * FFT_NFFT;                             // garde les segments les plus frais
  var acc = new Float64Array(FFT_NFFT);
  var re = new Float64Array(FFT_NFFT), im = new Float64Array(FFT_NFFT);
  for (var s = 0; s < nseg; s++) {
    var base = (start + s * FFT_NFFT) * 2;
    for (var i = 0; i < FFT_NFFT; i++) { var w = fftHann[i]; re[i] = fl[base + 2 * i] * w; im[i] = fl[base + 2 * i + 1] * w; }
    fftRun(re, im);
    for (var i2 = 0; i2 < FFT_NFFT; i2++) acc[i2] += re[i2] * re[i2] + im[i2] * im[i2];
  }
  var half = FFT_NFFT >> 1;
  var step = Math.max(1, (FFT_NFFT / 1024) | 0);                   // sous-échantillonne pour le transport
  var freqs = [], psd = [];
  /* ZOOM : bins gardes autour du continu. Sous 1 il n y a rien de plus large
     que la bande complete — 0,5 et 0,25 rendent donc TOUTE la bande, sans
     rognage. C est une borne physique, pas un choix. */
  var keep = Math.min(half, Math.max(8, Math.round(half / FFT_ZOOM)));
  var kLo = half - keep, kHi = half + keep;
  for (var k = 0; k < FFT_NFFT; k += step) {
    if (k < kLo || k > kHi) continue;
    var srcBin = (k + half) % FFT_NFFT;                            // fftshift
    freqs.push(Math.round((k - half) * rate / FFT_NFFT / 1e3 * 10) / 10);   // kHz, 1 décimale
    psd.push(Math.round((10 * Math.log10(acc[srcBin] / nseg + 1e-12)) * 100) / 100);
  }
  return { freqs: freqs, psd: psd };
}

// [2026-08-16] RESOLUTION DYNAMIQUE DE LA SOURCE.
// Le probleme : un cfile qui REBOUCLE est le mauvais objet pour fftReadTail, qui
// lit la queue d'apres statSync().size. A chaque rebouclage la taille s'effondre,
// nbytes tombe sous FFT_NFFT*8, la fonction rend null et la pane se vide ; autour
// du point de bouclage elle lit en plus un melange incoherent. C'est ce que
// l'operateur voyait « peter » sur /dev/shm/dsp_iq.cfile toutes les ~29 s.
// La FIFO est le bon objet : fftReadLive l'ouvre en O_RDWR|O_NONBLOCK (donc
// jamais d'EOF), garde un tampon glissant borne, et la cree au besoin.
// On prefere donc la FIFO DES QU'ELLE EXISTE, et on retombe sur le cfile sinon —
// ce qui laisse shunt_legit (hors mode pont, producteur = calypso-ipc-device sur
// /dev/shm/dsp_iq.cfile) fonctionner exactement comme avant.
// L'ordre compte : la PREMIERE fifo qui existe gagne, et on retombe sur le
// cfile de la table si aucune n'est la. /tmp/iq_fft_ms.fifo est celle du mode
// pont (le cas courant) ; /dev/shm/dsp_iq.fifo reste pour shunt_legit, ou le
// producteur est calypso-ipc-device.
const FFT_FIFO_PREF = {
  // One source per signal: the DSP input (dsp_iq.fifo) is the source 'dsp-in',
  // no longer a fallback of 'ms' (it showed the same spectrum twice).
  ms:  (process.env.FIFO_MS  || '/tmp/iq_fft_ms.fifo').split(','),
  bts: (process.env.FIFO_BTS || '/tmp/iq_fft.fifo').split(','),
};
function fftPath(src, s) {
  const cands = FFT_FIFO_PREF[src] || [];
  for (const f of cands) {
    if (!f) continue;
    try { if (fs.statSync(f).isFIFO()) return f; } catch (e) {}
  }
  // Aucune fifo presente : si le chemin de la table EST une fifo attendue,
  // fftReadLive la creera. Sinon on lit le cfile comme avant.
  return s.path;
}

// ═══ Moyennage TEMPOREL de la PSD ═══════════════════════════════════════════
// Le spectre du dashboard « piquait » : plancher hache, raies qui apparaissent
// et disparaissent d'une image a l'autre, cascade en rayures verticales - alors
// que la meme source, vue dans la pane tmux, donne une courbe lisse.
//
// Ce n'est pas la donnee qui differe, c'est l'ESTIMATEUR. Un periodogramme de
// Welch sur N segments a une variance qui ne descend qu'en 1/N : a 16 segments
// il reste ~25 % d'ecart-type sur chaque point, ce qui se voit exactement comme
// ca. Les afficheurs de spectre lissent donc AUSSI dans le temps - c'est ce que
// fait grgsm_fft_live, et c'est pour ca que sa courbe est propre.
//
// Moyenne exponentielle en dB (donc geometrique en puissance : c'est la bonne
// echelle, celle ou l'oeil lit le spectre). FFT_AVG = poids de l'ANCIEN :
//   0     aucun lissage, le comportement d'avant
//   0.8   ~5 images de memoire, le defaut : lisse sans trainer sur les bursts
//   0.95  tres lisse, mais un burst met une demi-seconde a s'effacer
// ── LE LISSAGE EST UNE CONSTANTE DE TEMPS, PAS UN NOMBRE D'IMAGES ───────────
// Un poids fixe par image lie la douceur a la cadence : en accelerant le
// rafraichissement de 150 a 60 ms, le meme 0,8 divisait la memoire par 2,5 et
// le spectre redevenait agite - on aurait « perdu » le lissage en gagnant de la
// fluidite, sans rien changer d'autre. On raisonne donc en SECONDES :
//     a = exp(-dt / TAU)
// dt etant l'intervalle REELLEMENT mesure entre deux requetes. La courbe garde
// la meme douceur que le navigateur poll a 7 ou a 20 images par seconde, et
// elle la garde aussi quand le serveur ralentit sous la charge.
var FFT_AVG_TAU = Math.max(0, parseFloat(process.env.FFT_AVG_TAU_MS || '400'));
var psdAvg = {};                                                    // src -> Float64Array
var psdLast = {};                                                   // src -> horodatage
function psdSmooth(src, psd) {
  if (!FFT_AVG_TAU) return psd;
  var now = Date.now();
  var dt = psdLast[src] ? (now - psdLast[src]) : FFT_AVG_TAU;
  psdLast[src] = now;
  // Une pause (onglet en arriere-plan, page rechargee) ne doit pas trainer :
  // au-dela de 5 TAU la memoire ne vaut plus rien, on repart de la mesure.
  if (dt > 5 * FFT_AVG_TAU) { delete psdAvg[src]; }
  var FFT_AVG = Math.exp(-dt / FFT_AVG_TAU);
  var prev = psdAvg[src];
  if (!prev || prev.length !== psd.length) {
    // Premiere image, ou la resolution vient de changer (/fftcfg) : on part de
    // la mesure plutot que d'un zero, sinon le spectre monte lentement depuis
    // le bas pendant une seconde a chaque changement de reglage.
    psdAvg[src] = Float64Array.from(psd);
    return psd;
  }
  var a = FFT_AVG, out = new Array(psd.length);
  for (var i = 0; i < psd.length; i++) {
    var v = prev[i] * a + psd[i] * (1 - a);
    // NaN/-Infinity (segment tout a zero) empoisonnerait la moyenne pour
    // toujours : un accumulateur ne se nettoie jamais tout seul.
    if (!isFinite(v)) v = psd[i];
    prev[i] = v; out[i] = v;
  }
  return out;
}

function psdJson(src) {
  if (!FFT_SRC[src]) src = 'ms';
  var s = FFT_SRC[src];
  try {
    var p = (src === 'ms' || src === 'bts') ? fftPath(src, s) : s.path;
    if (s.live && !fs.existsSync(p)) return { error: s.absent || ('source absente (' + p + ')'), label: s.label };
    var fl = fftIsFifo(p) ? fftReadLive(src, p) : fftReadTail(p);
    var r = fl ? fftWelch(fl, s.rate) : null;
    if (!r) return { error: "flux pas encore prêt (pas assez d'échantillons)", label: s.label };
    r.psd = psdSmooth(src, r.psd);
    return { label: s.label, arfcn: s.arfcn, rate: s.rate || FFT_RATE, freqs: r.freqs, psd: r.psd,
             palette: FFT_PALETTE, dr: FFT_DR, wfdir: FFT_WF_DIR, zoom: FFT_ZOOM,
             flip: FFT_FLIP, gain: FFT_GAIN, ofs: FFT_OFS };
  } catch (e) {
    // Le flux s'est tu : on oublie la moyenne, sinon la reprise repartirait
    // d'un spectre vieux de plusieurs minutes et mettrait des secondes a le
    // chasser.
    if (e && e.fftMute) { delete psdAvg[src]; return { error: e.message, label: s.label }; }
    if (e && e.code === 'ENOENT') return { error: 'source absente (' + s.path + ') — lance la stack', label: s.label };
    return { error: String((e && e.message) || e), label: s.label };
  }
}

function logTail(which) {                                           // queue brute du log (ANSI conservé)
  var p = logPath(which);
  if (!p) return { error: 'log inconnu' };
  try {
    var sz = fs.statSync(p).size;
    var n = Math.min(sz, FFT_LOG_BYTES);
    if (n === 0) return { text: '', path: p };
    var buf = Buffer.alloc(n);
    var fd = fs.openSync(p, 'r');
    try { fs.readSync(fd, buf, 0, n, sz > n ? sz - n : 0); } finally { fs.closeSync(fd); }
    // Le chemin part avec le texte : l'IHM peut dire « je lis osmo-bts-trx.log,
    // pas grgsm_clair.raw ». Un repli silencieux ferait prendre le journal de
    // la BTS pour le flux decode.
    var want = (FFT_LOG[which] || [])[0];
    return { text: buf.toString('utf8'), path: p,
             fallback: (want && want.trim() !== p) ? want.trim() : undefined };
  } catch (e) {
    if (e && e.code === 'ENOENT') return { error: 'log absent (' + p + ')', path: p };
    return { error: String((e && e.message) || e), path: p };
  }
}

// Configuration (osmo-operator's SQL base) and start/stop of the bench: conf-api.js
const confApi = require('./conf-api');

const httpServer = http.createServer(function(req, res) {
  if (confApi.handle(req, res)) return;
  if (req.url === '/conf') { req.url = '/conf.html'; }
  if (req.url === '/api/state') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ operators: operators, activeOpIds: activeOpIds, tsharkActive: tsharkActiveClients > 0 }));
  }
  if (req.url.split('?')[0] === '/api/fft/sources') {   // the IQ sources, by level of the chain
    var sb = Buffer.from(JSON.stringify({ niveaux: FFT_NIVEAUX, sources: fftSources() }));
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': sb.length });
    return res.end(sb);
  }
  if (req.url.split('?')[0] === '/psd') {     // FFT natif (Welch PSD en JS) → onglet FFT du dashboard
    var m = /[?&]src=([a-z0-9_-]+)/.exec(req.url);
    var body = Buffer.from(JSON.stringify(psdJson(m && FFT_SRC[m[1]] ? m[1] : 'ms')));
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': body.length });
    return res.end(body);
  }
  if (req.url.split('?')[0] === '/iqrec') {   // enregistrement continu du flux I/Q vers un cfile
    // ?src=ms|bts  &on=1|0   (sans "on" : etat seul)
    var qs  = req.url.split('?')[1] || '';
    var qm  = /(?:^|&)src=(ms|bts)/.exec(qs);
    var qon = /(?:^|&)on=([01])/.exec(qs);
    var qsrc = qm ? qm[1] : 'bts';
    var out;
    try {
      if (!qon)              out = iqRecStat(qsrc);
      else if (qon[1] === '1') out = iqRecStart(qsrc);
      else                     out = iqRecStop(qsrc);
    } catch (e) { out = { src: qsrc, running: false, error: String(e && e.message || e) }; }
    var ib = Buffer.from(JSON.stringify(out));
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': ib.length });
    return res.end(ib);
  }
  if (req.url.split('?')[0] === '/logtail') { // queue des logs mobile (MS) / grgsm record (BTS)
    var lm = /[?&]which=(ms|bts_clair|bts_ciph|bts)/.exec(req.url);
    var lb = Buffer.from(JSON.stringify(logTail(lm ? lm[1] : 'ms')));
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': lb.length });
    return res.end(lb);
  }
  if (req.url.split('?')[0] === '/audio') {   // strip ?query (cache-buster) — sinon 404 statique
    res.writeHead(200, {
      'Content-Type': 'audio/mpeg', 'Transfer-Encoding': 'chunked',
      'Cache-Control': 'no-cache, no-store', 'Connection': 'keep-alive',
    });
    audioBridge.pipeToClient(res);
    return;
  }
  if (req.url.split('?')[0] === '/fftcfg') {        // lecture ET reglage a chaud
    var qs = new URLSearchParams(req.url.split('?')[1] || '');
    var pal = (qs.get('palette') || '').toLowerCase();
    var dr = parseFloat(qs.get('dr')), zm = parseFloat(qs.get('zoom'));
    if (pal && FFT_PALETTES.indexOf(pal) >= 0) FFT_PALETTE = pal;
    if (isFinite(dr)) FFT_DR = Math.max(6, Math.min(120, dr));
    if (isFinite(zm)) FFT_ZOOM = Math.max(0.25, Math.min(64, zm));
    if (qs.has('dir')) { var d = (qs.get('dir')||'').toLowerCase();
      if (d === 'up' || d === 'down') FFT_WF_DIR = d; }
    if (qs.has('flip')) FFT_FLIP = (qs.get('flip') === '1' || qs.get('flip') === 'true');
    var gn = parseFloat(qs.get('gain')), of = parseFloat(qs.get('ofs'));
    if (isFinite(gn)) FFT_GAIN = Math.max(0.05, Math.min(0.98, gn));
    if (isFinite(of)) FFT_OFS  = Math.max(0.00, Math.min(0.90, of));
    res.writeHead(200, { 'Content-Type':'application/json', 'Cache-Control':'no-store' });
    return res.end(JSON.stringify(fftCfg()));
  }
  var fp = req.url === '/' ? '/index.html' : req.url;
  fp = path.join(webDir, fp);
  var ct = MIME[path.extname(fp)] || 'application/octet-stream';
  fs.readFile(fp, function(err, data) {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    /* Pas de cache sur html/js/css : le serveur relit a chaque requete, mais le
       NAVIGATEUR gardait sa copie — des corrections verifiees sur le fil etaient
       absentes a l ecran. */
    var h = { 'Content-Type': ct };
    if (/\.(html|js|css)$/.test(fp)) {
      h['Cache-Control'] = 'no-store, no-cache, must-revalidate';
      h['Pragma'] = 'no-cache'; h['Expires'] = '0';
    }
    res.writeHead(200, h);
    res.end(data);
  });
});

// ─── WebSocket Server ────────────────────────────────────────
const wss = new WebSocketServer({ server: httpServer });

// ─── Capture IQ (cfile) : record/stop + commande grgsm_decode par type ──────
function recBroadcast(obj) {
  if (!obj.ts) obj.ts = Date.now();
  var m = JSON.stringify(obj);
  clients.forEach(function (c) { if (c.ws.readyState === WebSocket.OPEN) c.ws.send(m); });
}
// Dernier Kc non nul vu : le Kc est effacé à l'idle (DM_EST/DM_REL) -> à l'arrêt
// d'un record il est souvent déjà à zéro. On garde le dernier Kc RÉEL pour que la
// commande « deciphered » (avec clé) reste exploitable.
//
// [2026-08-31] ON LISAIT LE MAUVAIS FICHIER — c'est pour ça que le dashboard
// n'affichait JAMAIS de Kc. Il y a DEUX chemins (calypso_kc.h) :
//   /dev/shm/calypso_kc     historique et PARTAGÉ. osmocon le remet à 32 zéros
//                           sur DM_EST_REQ, en pleine session chiffrée, dès que
//                           le mobile ouvre un lien de plus (SAPI 3 du SMS).
//                           C'est le seul que ce serveur lisait : il y trouvait
//                           des zéros, lastKc restait null, et l'interface
//                           annonçait « Kc absent » au milieu d'une session A5/1.
//   /dev/shm/calypso_kc_l1  AUTORITAIRE : écrit par le SEUL shunt DSP
//                           (calypso_dsp_shunt.c:2188) depuis d_a5mode et a_kc
//                           du NDB — l'état de chiffrement RÉEL de la L1.
//                           Personne d'autre ne connaît ce fichier.
// pont.py:165 applique déjà cette préférence ; on l'aligne ici.
//
// LA RÈGLE, la même que pont.py : l'autoritaire d'abord, et une fois qu'il
// répond on n'en redescend JAMAIS. Un algo=0 venu de LUI veut vraiment dire
// « en clair » et se croit ; retomber sur l'historique à ce moment-là, ce
// serait réintroduire la course qu'on vient de supprimer. L'historique ne sert
// que si le fichier autoritaire est ABSENT (binaire QEMU pas reconstruit).
var KC_PATH    = '/dev/shm/calypso_kc';
var KC_L1_PATH = '/dev/shm/calypso_kc_l1';
var kcSrc = null;                  // null = à élire, puis 'l1' ou 'legacy'

// Enregistrement courant ({algo, kc}) ou null si AUCUN producteur. Injecté dans
// rec.js pour qu'il n'existe qu'UNE règle de choix dans tout le serveur.
function kcReadRecord() {
  var cands = kcSrc === 'l1'     ? [[KC_L1_PATH, 'l1']]
            : kcSrc === 'legacy' ? [[KC_PATH, 'legacy']]
            :                      [[KC_L1_PATH, 'l1'], [KC_PATH, 'legacy']];
  for (var i = 0; i < cands.length; i++) {
    var b;
    try { b = fs.readFileSync(cands[i][0]); } catch (e) { continue; }
    if (b.length < 14) continue;   // pwrite partiel : on réessaiera au prochain tick
    if (kcSrc !== cands[i][1]) { kcSrc = cands[i][1]; log('[kc] source : ' + cands[i][0]); }
    return { algo: b[4], kc: b.slice(6, 14) };
  }
  kcSrc = null;                    // plus de producteur : ré-élection au prochain run
  return null;
}

var lastKc = null;
setInterval(function () {
  var r = kcReadRecord();
  if (r && r.algo >= 1 && r.algo <= 3 && !r.kc.every(function (x) { return x === 0; })) {
    lastKc = { algo: r.algo,
               spaced: Array.from(r.kc).map(function (x) { return x.toString(16).padStart(2, '0'); }).join(' '),
               tsMs: Date.now(), src: 'shm' };
  }
}, 250);
const recorder = require('./rec.js')({ broadcast: recBroadcast, log: log,
                                       getLastKc: function () { return lastKc; },
                                       readKcRecord: kcReadRecord });

// ─── État chiffrement A5 (badge dashboard) : état de SESSION, pas de trame ────
// [2026-08-16] LE BADGE OSCILLAIT ENTRE A5/0 ET A5/1. Deux défauts, tous deux la
// même erreur de nature : on affichait un état de TRAME là où l'opérateur attend
// l'état de la SESSION.
//   1. `mode` était lu dans l'environnement de `calypso-ipc-device`, qui
//      N'EXISTE PAS en mode CALYPSO_BRIDGE=pont (start-direct.sh pose
//      SKIP_IPC_DEVICE=1). Le pgrep échouait, `mode` restait '?', et le badge ne
//      voyait donc JAMAIS l'a5/1 dans ce mode.
//   2. `algo`/`active` étaient recalculés toutes les 3 s en RELISANT
//      /dev/shm/calypso_kc. Ce fichier est transitoire par construction : purgé
//      au démarrage du pont, effacé au teardown, et absent tant qu'aucun
//      CIPHERING MODE COMMAND n'est passé. Le badge suivait donc la présence
//      d'une clé À UN INSTANT — d'où la bascule A5/0 ↔ A5/1 en cours de session.
// Désormais : le mode vient de l'AUTORITÉ (la directive `encryption` d'osmo-bsc,
// c'est elle qui décide de ce qui se passe sur l'air), et « une clé a été vue »
// est VERROUILLÉ pour la durée du run. Le verrou n'est relâché qu'au changement
// de run, détecté par le PID d'osmo-bsc — sinon un badge « A5/1 vu » survivrait
// à une relance en a5/0 et mentirait dans l'autre sens.
var A5_BSC_CFG = process.env.OSMO_BSC_CFG || '/etc/osmocom/osmo-bsc.cfg';
var a5Latch = { run: null, seen: false, algo: 0, mode: '?' };

function a5StackRunId() {
  // Identité du run : le PID d'osmo-bsc change à chaque relance de la pile.
  try { return execFileSync('pgrep', ['-f', 'osmo-bsc -c']).toString().split('\n')[0].trim(); }
  catch (e) { return ''; }
}

function a5SessionMode() {
  // 1) L'autorité : ce que le BSC impose réellement sur l'air.
  try {
    var m = fs.readFileSync(A5_BSC_CFG, 'utf8').match(/^[ \t]*encryption[ \t]+a5[ \t]+([0-9 \t]+)/m);
    if (m) return 'a5 ' + m[1].trim().replace(/[ \t]+/g, ' ');
  } catch (e) {}
  // 2) Secours : ENCRYPTION= dans l'environnement d'un process de la pile. La
  //    liste couvre les modes où tel ou tel composant n'existe pas — l'ancien
  //    code n'essayait QUE calypso-ipc-device, absent en mode pont.
  var cands = ['calypso-ipc-device -u', 'pont/pont.py', 'osmo-bts-trx',
               'qemu-system-arm.*calypso', 'run.sh'];
  for (var c = 0; c < cands.length; c++) {
    try {
      var pid = execFileSync('pgrep', ['-f', cands[c]]).toString().split('\n')[0].trim();
      if (!pid) continue;
      var env = fs.readFileSync('/proc/' + pid + '/environ', 'utf8').split('\0');
      for (var i = 0; i < env.length; i++)
        if (env[i].indexOf('ENCRYPTION=') === 0) return env[i].slice(11);
    } catch (e) {}
  }
  return '?';
}

function readA5Status() {
  var run = a5StackRunId();
  if (run !== a5Latch.run) {
    // Nouveau run : on relâche le verrou ET le cache de clé, sinon la clé du run
    // précédent re-verrouillerait immédiatement le badge.
    a5Latch = { run: run, seen: false, algo: 0, mode: a5SessionMode() };
    lastKc = null;
    kcSrc  = null;   // le teardown a effacé les deux fichiers : on ré-élit la source
    log('[a5] nouveau run (osmo-bsc pid=' + (run || '?') + ') — badge remis à ' + a5Latch.mode);
  }
  // src !== 'vty' : le VTY prouve que l'ABONNE detient un Kc (issu de
  // l'authentification), pas qu'un chiffrement a eu lieu sur l'air. Seule une
  // cle vue sur la L1 (shm) verrouille le badge, sinon il passerait a « A5/1 vu »
  // des l'authentification d'un reseau qui n'a encore rien chiffre.
  if (lastKc && lastKc.algo >= 1 && lastKc.src !== 'vty') { a5Latch.seen = true; a5Latch.algo = lastKc.algo; }
  // `algo` reflète le mode de session tant qu'aucune clé n'a été observée : sans
  // ça le badge afficherait « clair » pendant toute la phase d'attachement d'un
  // réseau pourtant configuré en a5/1.
  var mAlgo = /a5\D*([1-3])/.exec(a5Latch.mode);
  var algo = a5Latch.algo || (mAlgo ? parseInt(mAlgo[1], 10) : 0);
  return { mode: a5Latch.mode, algo: algo, active: a5Latch.seen, session: true };
}
// ─── Kc PAR LE VTY DU MOBILE : LA SOURCE QUI SURVIT ─────────────────────────
// [2026-08-31] /dev/shm/calypso_kc_l1 dit l'etat de chiffrement de la L1 A CET
// INSTANT : le shunt le remet a zero des que le firmware repasse en clair.
// Mesure, un seul run : seq=1 EN CLAIR -> seq=2 A5/1 Kc=c7d20e13126d0c00 ->
// seq=3 EN CLAIR. Echantillonner ce fichier toutes les 250 ms, c'est donc le
// trouver a zero la plupart du temps, et perdre la cle pour de bon si le tick
// tombe a cote de la fenetre chiffree.
//
// Le mobile, LUI, la garde : subscr->key vient du vecteur d'authentification et
// ne suit pas l'etat de la couche 1. `show subscriber` l'imprime
// (osmocom-bb common/vty.c:241 -> subscriber.c:518) :
//     Key: sequence 0  c7 d2 0e 13 12 6d 0c 00
// Verifie le 31/08 sur osmo-operator-2 : MEME valeur que celle journalisee par
// le shunt, et encore la alors que le fichier etait deja remis a zero.
//
// Lecture SEULE, sans effet de bord : une connexion courte, une commande
// d'affichage, on referme. Aucun effet sur le pipeline radio.
var KC_VTY_PORT    = parseInt(process.env.OSMO_KC_VTY_PORT || VTY_PORTS.bb1, 10);
var KC_VTY_TIMEOUT = 2500;

// « Key: sequence 0  c7 d2 0e 13 12 6d 0c 00 » -> { seq, spaced }. Une cle a 8
// octets nuls n'en est pas une : le mobile n'imprime la ligne que si key_seq
// != 7, mais autant ne pas propager un cas degenere.
function kcParseVty(txt) {
  var m = /Key:\s*sequence\s+(\d+)\s+((?:[0-9a-fA-F]{2}\s+){7}[0-9a-fA-F]{2})/.exec(txt);
  if (!m) return null;
  var oct = m[2].trim().split(/\s+/).map(function (x) { return x.toLowerCase(); });
  if (oct.length !== 8 || oct.every(function (x) { return x === '00'; })) return null;
  return { seq: parseInt(m[1], 10), spaced: oct.join(' ') };
}

function kcPollVty(cb) {
  var net = require('net'), buf = '', done = false, s;
  function fini(res) { if (done) return; done = true; try { s.destroy(); } catch (e) {} cb(res); }
  try { s = require('net').connect({ host: '127.0.0.1', port: KC_VTY_PORT }); }
  catch (e) { return cb(null); }
  s.setTimeout(KC_VTY_TIMEOUT);
  s.on('error',   function () { fini(null); });
  s.on('timeout', function () { fini(kcParseVty(buf)); });
  s.on('close',   function () { fini(kcParseVty(buf)); });
  // La banniere arrive avant l'invite : on laisse le VTY s'annoncer, sinon la
  // commande part dans le vide et il ne repond jamais.
  s.on('connect', function () { setTimeout(function () { try { s.write('show subscriber\r\n'); } catch (e) {} }, 300); });
  s.on('data', function (d) { buf += d.toString('utf8'); var r = kcParseVty(buf); if (r) fini(r); });
}

// 5 s : c'est un aller-retour reseau, pas une lecture de fichier — et une cle
// qui ne bouge qu'a l'authentification n'a pas besoin de mieux.
setInterval(function () {
  kcPollVty(function (r) {
    if (!r) return;
    // L'ALGO ne vient pas du VTY. On garde celui que la L1 a publie si on l'a
    // vu, sinon celui que le BSC impose : le badge et la commande grgsm doivent
    // parler du meme A5.
    var algo = (lastKc && lastKc.algo >= 1) ? lastKc.algo : (a5Latch.algo || 0);
    if (!algo) { var mm = /a5\D*([1-3])/.exec(a5Latch.mode); algo = mm ? parseInt(mm[1], 10) : 1; }
    if (!lastKc || lastKc.spaced !== r.spaced || lastKc.src !== 'vty')
      log('[kc] VTY ' + KC_VTY_PORT + ' : Kc=' + r.spaced.replace(/ /g, '') +
          ' (key_seq ' + r.seq + ', A5/' + algo + ')');
    lastKc = { algo: algo, spaced: r.spaced, tsMs: Date.now(), src: 'vty' };
  });
}, 5000);

setInterval(function () { var d = readA5Status(); d.lastKc = lastKc ? lastKc.spaced : ''; d.kcSrc = lastKc ? lastKc.src : ''; recBroadcast({ type: 'a5_status', data: d }); }, 3000);

wss.on('connection', function(ws, req) {
  log('Client connected from ' + req.socket.remoteAddress);
  var clientId      = Date.now() + '-' + Math.random().toString(36).substr(2, 9);
  var vtyMgr        = new VtySessionManager(ws);
  var tsharkSession = new TsharkSession(ws, clientId);
  var clientObj     = { ws: ws, vtyMgr: vtyMgr, tsharkSession: tsharkSession, clientId: clientId };
  clients.add(clientObj);

  ws.send(JSON.stringify({
    type: 'init',
    data: { operators: operators, activeOpIds: activeOpIds, vtyPorts: VTY_PORTS, tsharkActive: tsharkActiveClients > 0, a5: readA5Status() },
    ts: Date.now(),
  }));

  ws.on('message', function(raw, isBinary) {
    // Trames BINAIRES = PCM du micro navigateur. Le tableau de bord ne parle
    // que JSON (texte), donc aucune ambiguite : pas de sniffing de contenu.
    if (isBinary) { micBridge.write(raw, clientId); return; }
    var msg; try { msg = JSON.parse(raw); } catch(e) { return; }
    switch (msg.type) {
      case 'vty_connect':            vtyMgr.connect(msg.opId, msg.component, msg.ip); break;
      case 'vty_exec':               vtyMgr.exec(msg.key, msg.cmd);                   break;
      case 'vty_complete':           vtyMgr.complete(msg.key, msg.partial);          break;
      case 'vty_disconnect':         vtyMgr.disconnect(msg.key);                      break;
      case 'tshark_start':           tsharkSession.start();                           break;
      case 'tshark_stop':            tsharkSession.stop();                            break;
      case 'packet_hex_request':     tsharkSession.fetchHex(msg.frameNum);            break;
      case 'packet_dissect_request': tsharkSession.fetchDissect(msg.frameNum);        break;
      case 'mic_start': {
        // start() rend { on, reason } : le client doit pouvoir AFFICHER pourquoi
        // le micro ne s'est pas arme, sinon la panne est indiscernable d'un
        // micro qui marche mais ne porte rien.
        var st = micBridge.start(clientId, ws);
        ws.send(JSON.stringify({ type: 'mic_state', data: st, ts: Date.now() }));
        break;
      }
      case 'mic_stop':
        micBridge.stop(clientId);
        ws.send(JSON.stringify({ type: 'mic_state', data: { on: false, reason: '' }, ts: Date.now() }));
        break;
      case 'poll':                   pollAll();                                        break;
      // [2026-08-16] `kc` etait JETE ici : l'interface l'envoyait bien
      // (index.html toggleRec -> kc: document.getElementById('rec-kc').value)
      // mais il n'entrait pas dans opts, donc rec.js retombait toujours sur le
      // Kc capture automatiquement et le champ de saisie n'avait AUCUN effet.
      case 'record_start':           recorder.start(msg.source, { m: msg.m, t: msg.t, kc: msg.kc }, ws); break;
      case 'record_stop':            recorder.stop(ws);                               break;
    }
  });

  ws.on('close', function() {
    clients.delete(clientObj);
    vtyMgr.closeAll();
    tsharkSession.stop();
    setTimeout(function() { fs.unlink(tsharkSession.pcap, function() {}); }, 1500);   // son pcap part avec lui
    micBridge.stop(clientId);          // sinon pacat survit au client parti
    log('Client ' + clientId + ' disconnected');
  });
});

// ─── HTTPS : contexte securise, requis par getUserMedia (bouton micro) ──────
// getUserMedia n'existe que sur https:// ou http://localhost. Sans ce listener,
// le pont micro navigateur -> gsm_mic est inaccessible depuis une IP distante.
// Meme gestionnaire de requetes, meme WebSocket : on ajoute une porte, on ne
// deplace rien. Certificat auto-signe -> le navigateur avertira une fois.
const HTTPS_PORT = parseInt(process.env.HTTPS_PORT || '443');
const TLS_CERT   = process.env.TLS_CERT || '/etc/osmo-web-tls/cert.pem';
const TLS_KEY    = process.env.TLS_KEY  || '/etc/osmo-web-tls/key.pem';
var httpsServer = null;
try {
  if (fs.existsSync(TLS_CERT) && fs.existsSync(TLS_KEY)) {
    httpsServer = https.createServer(
      { cert: fs.readFileSync(TLS_CERT), key: fs.readFileSync(TLS_KEY) },
      httpServer.listeners('request')[0]);
    // La MEME instance WebSocketServer sert les deux : sinon les clients https
    // n'auraient pas de WebSocket, donc ni VTY, ni tshark, ni micro.
    httpsServer.on('upgrade', function(req, sock, head) {
      wss.handleUpgrade(req, sock, head, function(ws) { wss.emit('connection', ws, req); });
    });
    httpsServer.listen(HTTPS_PORT, function() {
      log('HTTPS sur :' + HTTPS_PORT + ' (certificat auto-signe : le navigateur '
          + 'avertira une fois ; c\'est ce contexte securise qui autorise le micro)');
    });
    httpsServer.on('error', function(e) { log('HTTPS indisponible : ' + e.message); });
  } else {
    log('HTTPS non arme : certificat absent (' + TLS_CERT + '). Le bouton micro '
        + 'restera refuse par le navigateur hors http://localhost.');
  }
} catch (e) { log('HTTPS erreur : ' + e.message); }

// ─── Boot ────────────────────────────────────────────────────
httpServer.listen(PORT, function() {
  discoverOperators().then(function(ops) {
    activeOpIds = ops;
    log('osmo-egprs-web listening on :' + PORT);
    log('Operators: [' + ops.join(', ') + '] (' + ops.length + ')');
    log('Capture filter: udp port ' + GSMTAP_UDP + ' or sctp');
    log('PCAP: ' + PCAP_PATH.replace(/\.pcap$/, '') + '-<client>.pcap (un par client)');
  });
});

setInterval(pollAll, POLL_MS);
setTimeout(pollAll, 1500);

process.on('SIGINT', function() {
  log('Shutting down');
  try { audioBridge._stop(); } catch (e) {}
  clients.forEach(function(c) { c.tsharkSession.stop(); c.vtyMgr.closeAll(); });
  wss.close();
  httpServer.close();
  process.exit(0);
});
