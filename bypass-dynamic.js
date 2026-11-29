#!/usr/bin/env node
'use strict'
// ============================================================
//  sonar-bypass v2 :: dynamic Sonar bypass (raw socket + codec)
//
//  - packet IDs + payload layouts come from minecraft-data
//    (see resources/codec.js) so there is nothing
//    version specific hardcoded here.
//  - the minecraft-protocol client is only used for the
//    handshake/login; every config/play reply is emitted raw,
//    which is what lets us answer Sonar's hidden checks.
//
//  Run:
//    HOST=.. PORT=.. USERNAME=.. VERSION=1.20.4 node bypass-dynamic.js
// ============================================================

const path = require('path')
const fs = require('fs')
const mc = require('minecraft-protocol')
const { Codec, varint } = require(path.join(__dirname, 'resources', 'codec.js'))

// Sonar's collision-block table (stateId -> height) extracted from its source
const BLOCK_DIR = path.join(__dirname, 'resources', 'blockstates')
const BLOCK_HEIGHTS = JSON.parse(fs.readFileSync(path.join(BLOCK_DIR, 'blockheights.json'), 'utf8'))
const VERSION_MAP = JSON.parse(fs.readFileSync(path.join(BLOCK_DIR, 'versionmap.json'), 'utf8'))

const HOST = process.env.HOST || '127.0.0.1'
const PORT = parseInt(process.env.PORT || '25565', 10)
const UNAME = process.env.USERNAME || 'dybot'
const VERSION = process.env.VERSION || '1.20.4'
const BRAND_MODE = process.env.BRAND_MODE || 'sync'

// ---- version / protocol resolution (with fallback for brand-new versions) ----
// minecraft-data may not know an unreleased protocol yet (e.g. 26.2 / 776).
// We still know the real protocol number from Sonar's own table, so we borrow
// the nearest known packet layout and keep the true protocol for the handshake.
const mcData = require('minecraft-data')
const PROTO_BY_MC = {}
for (const [p, v] of Object.entries(VERSION_MAP)) PROTO_BY_MC[v] = parseInt(p, 10)

const exactData = (() => { try { return mcData(VERSION) } catch { return null } })()
const REAL_PROTO = (exactData && exactData.version && exactData.version.version) || PROTO_BY_MC[VERSION]
if (!REAL_PROTO) throw new Error(`unknown version "${VERSION}" - not in minecraft-data and not in Sonar's protocol table`)

const codec = new Codec(VERSION, { protocol: REAL_PROTO })
const cb = (s, n) => codec.id(s, 'toClient', n)
const sb = (s, n) => codec.id(s, 'toServer', n)

// resolve the Sonar-side block-height table for this client build
const SONAR_VER = VERSION_MAP[String(REAL_PROTO)]
const HEIGHTS = (SONAR_VER && BLOCK_HEIGHTS[SONAR_VER]) || {}
const BLOCKS_BY_STATE = codec.data.blocksByStateId || {}
const blockName = (stateId) => (BLOCKS_BY_STATE[stateId] ? BLOCKS_BY_STATE[stateId].name : null)
const layoutNote = codec.exact ? '' : ` [layout borrowed from ${codec.data.version.minecraftVersion}]`
console.log(`[*] version ${VERSION} (proto ${REAL_PROTO} -> sonar ${SONAR_VER}) block states: ${Object.keys(HEIGHTS).length}${layoutNote}`)

// ---- id table (all resolved dynamically) ----
const ID = {
  // configuration
  cfgReg: cb('configuration', 'registry_data'),
  cfgKa: cb('configuration', 'keep_alive'),
  cfgFin: cb('configuration', 'finish_configuration'),
  sbSettings: sb('configuration', 'settings'),
  sbBrand: sb('configuration', 'custom_payload'),
  sbCfgKa: sb('configuration', 'keep_alive'),
  sbCfgFin: sb('configuration', 'finish_configuration'),
  sbSettingsPlay: sb('play', 'settings'),
  sbBrandPlay: sb('play', 'custom_payload'),
  // play clientbound
  cbJoin: cb('play', 'login'),
  cbKick: cb('play', 'kick_disconnect') ?? cb('play', 'disconnect'),
  cbPing: cb('play', 'ping') ?? cb('play', 'transaction'),
  cbHeld: cb('play', 'held_item_slot'),
  cbAnim: cb('play', 'animation'),
  cbMbc: cb('play', 'multi_block_change'),
  cbKa: cb('play', 'keep_alive'),
  cbPos: cb('play', 'position'),
  // play serverbound
  sbPong: sb('play', 'pong') ?? sb('play', 'transaction'),
  sbHeld: sb('play', 'held_item_slot'),
  sbSwing: sb('play', 'arm_animation') ?? sb('play', 'swing_arm'),
  sbKa: sb('play', 'keep_alive'),
  sbPos: sb('play', 'position_look'),
  sbTele: sb('play', 'teleport_confirm'),
  sbVehicle: sb('play', 'vehicle_move'),
  sbBoat: sb('play', 'steer_boat') ?? sb('play', 'paddle_boat'),
  sbInput: sb('play', 'player_input'),
  sbSteerVehicle: sb('play', 'steer_vehicle'),
  sbLook: sb('play', 'look'),
  sbTick: sb('play', 'tick_end')
}

// how this protocol version drives the vehicle check:
//  - >= 1.21.2 : serverbound "player_input" (bitflags); the rotation
//                packet triggers the input handling server-side.
//  - <  1.21.2 : serverbound "steer_vehicle" (old player input) carries
//                the input and triggers the handling.
const PROTO = REAL_PROTO
const VEHICLE_INPUT_ON_LOOK = PROTO >= 768
const MIN_VEHICLE_PACKETS = 2 // config: verification.checks.vehicle.minimum-packets

// 1.21.2 (protocol 768) reversed the teleport handshake: the client sends its
// position rotation BEFORE the teleport confirm, and Sonar checks exactly that
// ordering ("expected position rotation but got teleport confirm"). 1.21.4+
// went back to confirm-first, so this is gated on the protocol number.
const POSROT_BEFORE_CONFIRM = PROTO === 768

// ---- legacy / modern capability gates (derived from the codec only) ----
//  - >= 1.20.2 : a dedicated "configuration" state carries settings + brand
//  - older     : login success moves straight into play and the same two
//                packets travel in the play state
//  - <  1.13   : plugin-message channels are not namespaced yet
const HAS_CONFIGURATION = ID.cfgFin !== undefined || ID.sbCfgFin !== undefined
const HELLO_STATE = HAS_CONFIGURATION ? 'configuration' : 'play'
const BRAND_CHANNEL = PROTO >= 393 ? 'minecraft:brand' : 'MC|Brand'

// Sonar's "protocol" check sends a transaction on every protocol, but the
// ping/pong pair only exists from 1.17 (proto 755). Same intent, two very
// different payloads: legacy = {windowId, action: i16, accepted}, modern = a
// single i32 id. Both resolved from the codec, never hardcoded.
const PING_PKT = codec.id('play', 'toClient', 'ping') !== undefined ? 'ping' : 'transaction'
const PONG_PKT = codec.id('play', 'toServer', 'pong') !== undefined ? 'pong' : 'transaction'
const TX_LEGACY = PONG_PKT === 'transaction'

// some packets gained/lost fields over the years; build replies from the
// codec's own defaults so we never add a byte the layout does not declare
const animDefaults = codec.defaults('play', 'toServer', 'arm_animation') || {}

// ---- framing helpers ----
function frame (id, body) {
  const full = Buffer.concat([varint(id), body || Buffer.alloc(0)])
  return Buffer.concat([varint(full.length), full])
}
function readVarIntOff (buf, off) {
  let n = 0, s = 0, i = off
  while (i < buf.length) {
    const b = buf[i++]
    n |= (b & 0x7f) << s
    if ((b & 0x80) === 0) return { value: n, bytes: i - off }
    s += 7
    if (s > 35) return null
  }
  return null
}

// ---- dynamic payload builders ----
function settingsPayload () {
  const vals = codec.defaults(HELLO_STATE, 'toServer', 'settings') || {}
  Object.assign(vals, {
    locale: 'en_us', viewDistance: 10, chatFlags: 0, chatColors: true,
    skinParts: 0x7f, mainHand: 1, enableTextFiltering: false, enableServerListing: false
  })
  return codec.encode(HELLO_STATE, 'toServer', 'settings', vals)
}
function brandPayload () {
  const brand = Buffer.from('vanilla', 'utf8')
  return codec.encode(HELLO_STATE, 'toServer', 'custom_payload', {
    channel: BRAND_CHANNEL,
    data: Buffer.concat([varint(brand.length), brand])
  })
}
const posFields = (codec.fields('play', 'toServer', 'position_look') || []).map((f) => f.name)
function posLook (y, onGround = false, x = 8, z = 8) {
  const v = { x, y, z, yaw: 0, pitch: 0 }
  if (posFields.includes('onGround')) v.onGround = onGround
  if (posFields.includes('flags')) v.flags = onGround ? 1 : 0
  return codec.encode('play', 'toServer', 'position_look', v)
}
function vehMove (y, x = 8, z = 8) {
  if (ID.sbVehicle === undefined) return null // legacy protocols have no vehicle_move
  return codec.encode('play', 'toServer', 'vehicle_move', { x, y, z, yaw: 0, pitch: 0, onGround: false })
}
function lookPayload () {
  return codec.encode('play', 'toServer', 'look', { yaw: 0, pitch: 0, onGround: false })
}
function inputPayload () {
  if (ID.sbInput !== undefined) {
    return codec.encode('play', 'toServer', 'player_input', { inputs: { forward: true } })
  }
  if (ID.sbSteerVehicle !== undefined) {
    return codec.encode('play', 'toServer', 'steer_vehicle', { sideways: 0, forward: 0, jump: 0 })
  }
  return null
}

// ============================================================
//  connect
// ============================================================
const CLIENT_VERSION = codec.exact ? VERSION : codec.data.version.minecraftVersion
const clientOpts = {
  host: HOST, port: PORT, username: UNAME,
  version: CLIENT_VERSION, auth: 'off', brand: 'vanilla', connectTimeout: 60000
}
const client = mc.createClient(clientOpts)
// when we borrowed an older layout, the handshake must still carry the real
// (newer) protocol number - setProtocol reads it from this same object
if (!codec.exact) clientOpts.protocolVersion = REAL_PROTO

const sendRaw = (id, body) => {
  if (id === undefined) return
  if (process.env.RAW_LOG === '1') console.log('[tx] phase=' + phase + ' id=0x' + id.toString(16) + ' len=' + ((body && body.length) || 0))
  try { client.socket.write(frame(id, body)) } catch (e) {}
}
const tickEnd = () => { if (ID.sbTick !== undefined) sendRaw(ID.sbTick, Buffer.alloc(0)) }

// block the library's auto-replies - we answer everything ourselves
const _origWrite = client.write.bind(client)
const BLOCKED = new Set([
  'settings', 'client_information', 'custom_payload', 'brand', 'pong',
  'finish_configuration', 'keep_alive', 'teleport_confirm', 'accept_teleportation',
  'position', 'position_look', 'arm_animation', 'held_item_slot',
  'vehicle_move', 'steer_boat', 'paddle_boat', 'player_input'
])
client.write = (name, params) => (BLOCKED.has(name) ? undefined : _origWrite(name, params))

// ============================================================
//  state
// ============================================================
let rawBuf = Buffer.alloc(0)
let phase = 'login' // login | configuration | play
let inPlay = false
let cfgSent = false
let helloAt = Date.now()

let telY1 = null, telY2 = null, spawnY = 0
let gravityActive = false, gY = 0, gDy = 0
const MAX_TICKS = 8

let lastTx = null, protoDone = false
let vPhase = 'WAITING', vMotion = 0, vY = 0
let blockH = 0
let lastHeldSlot = -1

// ============================================================
//  raw socket - the whole config/play conversation
// ============================================================
client.on('connect', () => {
  console.log(`[*] TCP connected ${UNAME} (${VERSION})`)
  if (!client.socket) return
  client.socket.on('data', (chunk) => {
    rawBuf = Buffer.concat([rawBuf, chunk])
    while (rawBuf.length) {
      const lenR = readVarIntOff(rawBuf, 0)
      if (!lenR || rawBuf.length < lenR.bytes + lenR.value) break
      const pkt = rawBuf.slice(lenR.bytes, lenR.bytes + lenR.value)
      rawBuf = rawBuf.slice(lenR.bytes + lenR.value)
      const idR = readVarIntOff(pkt, 0)
      if (!idR) continue
      const id = idR.value
      const body = pkt.slice(idR.bytes)
      if (process.env.RAW_LOG === '1') console.log('[rx] phase=' + phase + ' id=0x' + id.toString(16) + ' len=' + body.length)
      // dump disconnect bodies so login/config kicks are identifiable (F-33 debugging)
      if ((phase === 'login' || phase === 'configuration') && id === 0x00 && body.length) {
        console.log('[rx-disc] ' + body.toString('utf8').slice(0, 300))
      }
      handleServerbound(id, body)
    }
  })
})

function handleServerbound (id, body) {
  // ---- login success -> enter configuration ----
  if (phase === 'login' && id === cb('login', 'success')) {
    if (HAS_CONFIGURATION) {
      phase = 'configuration'
      // vanilla sends client information + brand right away
      if (!cfgSent) {
        cfgSent = true
        sendRaw(ID.sbSettings, settingsPayload())
        if (BRAND_MODE === 'sync') sendRaw(ID.sbBrand, brandPayload())
        else setTimeout(() => sendRaw(ID.sbBrand, brandPayload()), parseInt(BRAND_MODE, 10) || 30)
        console.log('[+] config: settings + brand sent')
      }
    } else {
      // legacy (pre-1.20.2): login success is the play transition; vanilla
      // sends settings + brand only after Join Game arrives, so we wait for it
      phase = 'play'; inPlay = true
      console.log('[+] play (legacy): awaiting join game for settings + brand')
    }
    return
  }

  if (phase === 'configuration') {
    if (id === ID.cfgKa) { sendRaw(ID.sbCfgKa, body); console.log('[+] cfg keepalive echoed'); return }
    if (id === ID.cfgReg && !cfgSent) {
      cfgSent = true
      sendRaw(ID.sbSettings, settingsPayload())
      sendRaw(ID.sbBrand, brandPayload())
      console.log('[+] config: settings + brand sent (on registry)')
      return
    }
    if (id === ID.cfgFin) {
      sendRaw(ID.sbCfgFin, Buffer.alloc(0))
      phase = 'play'; inPlay = true
      console.log('[+] finish_config -> PLAY')
      return
    }
    return
  }

  if (!inPlay) return

  // ---- legacy (pre-1.20.2): the client info + brand must reach Sonar's
  //      login handler BEFORE we answer its pre-join keepalive; the first
  //      play packet is either that keepalive or join game ----
  if (!HAS_CONFIGURATION && !cfgSent && (id === ID.cbJoin || id === ID.cbKa)) {
    cfgSent = true
    sendRaw(ID.sbSettingsPlay, settingsPayload())
    if (BRAND_MODE === 'sync') sendRaw(ID.sbBrandPlay, brandPayload())
    else setTimeout(() => sendRaw(ID.sbBrandPlay, brandPayload()), parseInt(BRAND_MODE, 10) || 30)
    console.log('[+] play (legacy): settings + brand sent (first play packet)')
    if (id === ID.cbKa) sendRaw(ID.sbKa, body) // answer only after the client info
    return
  }

  // ---- play: raw kick detection (don't depend on the library's parser) ----
  if (id === ID.cbKick) {
    let msg = ''
    try { msg = JSON.stringify(codec.decode('play', 'toClient', 'kick_disconnect', body)) }
    catch (e) { msg = body.toString('utf8') }
    console.log('[KICK-raw] ' + msg.slice(0, 400))
    if (isPassKick(msg)) {
      console.log('VERIFICATION PASSED - exiting 42')
      setTimeout(() => process.exit(42), 400)
    }
    return
  }

  // ---- play: hidden protocol checks ----
  if (id === ID.cbPing) {
    let tid = null
    try {
      const p = codec.decode('play', 'toClient', PING_PKT, body)
      tid = TX_LEGACY ? Number(p.action) : Number(p.id)
    } catch (e) {
      if (body.length >= 4) tid = body.readInt32BE(0)
      else if (body.length >= 3) tid = body.readInt16BE(1)
    }
    if (tid !== null && tid !== lastTx) {
      lastTx = tid
      const payload = TX_LEGACY
        ? codec.encode('play', 'toServer', 'transaction', { windowId: 0, action: tid, accepted: true })
        : codec.encode('play', 'toServer', 'pong', { id: tid })
      sendRaw(ID.sbPong, payload)
      console.log('[proto] ' + PING_PKT + ' echoed id=' + tid)
    }
    return
  }
  if (id === ID.cbHeld && body.length >= 1) {
    const sl = body.readInt8(0)
    // a vanilla client only sends SetHeldItem when the slot actually
    // changes; Sonar deliberately repeats the slot to catch bots that
    // answer every packet ("duplicate slot").
    if (sl >= 0 && sl <= 8 && sl !== lastHeldSlot) {
      lastHeldSlot = sl
      sendRaw(ID.sbHeld, codec.encode('play', 'toServer', 'held_item_slot', { slotId: sl }))
      console.log('[proto] held echoed sl=' + sl)
    }
    return
  }
  if (id === ID.cbAnim) {
    // 1.8's serverbound arm_animation has no fields at all; 1.9+ carries the hand
    sendRaw(ID.sbSwing, codec.encode('play', 'toServer', 'arm_animation', ('hand' in animDefaults) ? { hand: 0 } : {}))
    protoDone = true
    console.log('[proto] swing -> reply')
    return
  }
  if (id === ID.cbMbc && body.length >= 10) {
    try {
      // decode with the protocol definition instead of hand-parsing
      const mbc = codec.decode('play', 'toClient', 'multi_block_change', body)
      const recs = mbc.records || []
      // a multi_block_change carries a whole chunk section - modern servers
      // often send a single record, legacy ones send the entire section, so
      // scan every record for a block we actually have a height for.
      // The meaning of the packed number changed three times over the years:
      //   <= 1.12 : {horizontalPos, y, blockId} where blockId = (id << 4) | meta
      //   1.13-15  : {horizontalPos, y, blockId} where blockId = global state id
      //   >= 1.16 : one plain number, global state id in the HIGH bits (>> 12)
      // so try every encoding the record shape allows and keep the one that
      // actually exists in this version's height table (they cannot collide
      // meaningfully: the table only holds the collision blocks).
      let matched = false
      let firstRaw = null
      for (const rec of recs) {
        let stateIds
        if (rec !== null && typeof rec === 'object') {
          const packed = BigInt(rec.blockId !== undefined ? rec.blockId : (rec.stateId || 0))
          stateIds = [Number(packed >> 4n), Number(packed)]
        } else {
          const packed = typeof rec === 'bigint' ? rec : BigInt(rec)
          stateIds = [Number(packed >> 12n), Number(packed)]
        }
        if (firstRaw === null) {
          firstRaw = { rec, text: (JSON.stringify(rec, (k, v) => typeof v === 'bigint' ? v.toString() : v)), stateIds }
        }
        for (const stateId of stateIds) {
          if (HEIGHTS[stateId] !== undefined) {
            matched = true
            blockH = HEIGHTS[stateId]
            console.log('[mbc] raw=' + JSON.stringify(rec, (k, v) => typeof v === 'bigint' ? v.toString() : v) + ' stateId=' + stateId + ' blockH=' + blockH +
              (blockName(stateId) ? ' (' + blockName(stateId) + ')' : ''))
            break
          }
        }
      }
      if (!matched && firstRaw) {
        console.log('[mbc] ' + recs.length + ' records, no known block (first: ' + firstRaw.text + ' tried=' + firstRaw.stateIds.join('/') + ')')
      }
    } catch (e) { console.log('[mbc] decode error: ' + e.message) }
    return
  }
  if (id === ID.cbKa) {
    sendRaw(ID.sbKa, body) // echo exact 8 bytes
    console.log('[+] play keepalive vP=' + vPhase)
    if (protoDone) vehicleKeepalive()
    return
  }
  if (id === ID.cbPos) {
    // decode with the protocol definition so the field order
    // (teleportId first in 1.21+, last in 1.20.4) is handled for us
    let y = 0, teleportId = 0
    try {
      const pos = codec.decode('play', 'toClient', 'position', body)
      y = pos.y
      teleportId = Number(pos.teleportId || 0)
    } catch (e) { console.log('[pos] decode error:', e.message) }
    const confirmTeleport = () => {
      if (ID.sbTele !== undefined) {
        sendRaw(ID.sbTele, codec.encode('play', 'toServer', 'teleport_confirm', { teleportId }))
      }
    }
    if (telY1 === null) {
      telY1 = y
      console.log('[tele] 1st y=' + y)
      if (POSROT_BEFORE_CONFIRM) {
        // 1.21.2 quirk: Sonar stores the last rotation packet, but clears it
        // again on every client_tick_end. The rotation therefore has to be the
        // last packet before the confirm - the tick end goes after it.
        sendRaw(ID.sbPos, posLook(y))
        confirmTeleport()
        tickEnd()
      } else {
        confirmTeleport()
        sendRaw(ID.sbPos, posLook(y))
        tickEnd()
      }
    } else if (telY2 === null && y !== telY1) {
      telY2 = y
      spawnY = telY1 + telY2
      console.log('[tele] 2nd y=' + y + ' spawnY=' + spawnY.toFixed(2))
      if (!POSROT_BEFORE_CONFIRM) confirmTeleport() // classic order: confirm right away
      setTimeout(() => {
        if (POSROT_BEFORE_CONFIRM) {
          // 1.21.2: the rotation directly before the confirm is consumed by the
          // second confirm itself (handleMovement). It already sets the internal
          // y baseline, so a single rotation with that exact y follows - that is
          // what flips canFall. The usual two-packet pair would trip
          // "unexpected y motion" here.
          sendRaw(ID.sbPos, posLook(spawnY))
          confirmTeleport()
          sendRaw(ID.sbPos, posLook(spawnY))
          tickEnd()
        } else {
          // 1.8.x: Sonar 1.8 y-motion check rejects the +1e-4 nudge as
          // unexpected y motion (leg088a @ 1.8.8); a zero-motion baseline
          // packet flips canFall on 1.9+ (leg094e), so only nudge where
          // the server tolerates it.
          sendRaw(ID.sbPos, posLook(PROTO <= 47 ? spawnY : spawnY + 0.0001))
          sendRaw(ID.sbPos, posLook(spawnY))
          tickEnd()
        }
        setTimeout(startGravity, 150)
      }, 60)
    } else {
      confirmTeleport()
    }
    return
  }
}

// ============================================================
//  gravity
// ============================================================
function startGravity () {
  if (gravityActive) return
  gravityActive = true
  gY = spawnY; gDy = 0
  console.log('[+] GRAVITY start y=' + gY.toFixed(4))
  let t = 0
  const tick = () => {
    if (!gravityActive) return
    gDy = (gDy - 0.08) * 0.98
    gY += gDy; t++
    sendRaw(ID.sbPos, posLook(gY))
    tickEnd()
    if (t >= MAX_TICKS) {
      gravityActive = false
      // Sonar expects us to land exactly on top of the platform block:
      //   PLATFORM_Y (== spawnY - ceil(fallDistance) == spawnY - 4) + blockHeight
      sendRaw(ID.sbPos, posLook(spawnY - 4 + blockH, true))
      tickEnd()
      console.log('[+] land y=' + (spawnY - 4 + blockH).toFixed(4) + ' (blockH=' + blockH + ')')
      console.log('[+] -> Protocol stage')
      return
    }
    setTimeout(tick, 50)
  }
  setTimeout(tick, 50)
}

// ============================================================
//  vehicle
//
//  Sonar's VehicleHandler drives a strict packet-order check:
//    IN_BOAT  -> need PaddleBoat + VehicleMove + Look + Input
//    IN_AIR_AFTER_BOAT    -> need a movement packet (y <= boatY, !onGround)
//    IN_MINECART -> need Look + Input (paddles/moves are implicit)
//    IN_AIR_AFTER_MINECART-> movement packet -> success
//  It sends a KeepAlive on every state change, which we use as the
//  clock. minimum-packets=2 means we need 3 input rounds.
// ============================================================
function vehicleCycle (inBoat) {
  if (inBoat) {
    if (ID.sbBoat !== undefined) sendRaw(ID.sbBoat, codec.encode('play', 'toServer', 'steer_boat', { leftPaddle: true, rightPaddle: true }))
    vMotion -= 0.04; vY += vMotion
    const vm = vehMove(vY)
    if (vm) sendRaw(ID.sbVehicle, vm)
  }
  sendRaw(ID.sbLook, lookPayload())
  if (!VEHICLE_INPUT_ON_LOOK) sendRaw(ID.sbSteerVehicle, inputPayload())
}
function runVehicleCycles (inBoat) {
  console.log('[+] VEHICLE cycles ' + (inBoat ? 'IN_BOAT' : 'IN_MINECART') + ' y0=' + vY.toFixed(4))
  const rounds = MIN_VEHICLE_PACKETS + 1
  for (let c = 0; c < rounds; c++) setTimeout(() => vehicleCycle(inBoat), 100 + c * 130)
}
function vehicleKeepalive () {
  if (vPhase === 'WAITING') {
    vPhase = 'IN_BOAT'; vMotion = 0; vY = telY1 || 3000
    runVehicleCycles(true)
  } else if (vPhase === 'IN_BOAT') {
    // IN_AIR_AFTER_BOAT -> fall out of the boat to make Sonar spawn the minecart
    vPhase = 'AIR_BOAT'
    console.log('[+] VEHICLE done boat, falling')
    setTimeout(() => sendRaw(ID.sbPos, posLook(vY - 0.1, false)), 80)
  } else if (vPhase === 'AIR_BOAT') {
    vPhase = 'IN_MINECART'; vMotion = 0
    runVehicleCycles(false)
  } else if (vPhase === 'IN_MINECART') {
    vPhase = 'AIR_MINECART'
    console.log('[+] VEHICLE done minecart, falling')
    setTimeout(() => sendRaw(ID.sbPos, posLook(vY - 0.1, false)), 80)
  }
}

// ============================================================
//  result
// ============================================================
client.on('kick_disconnect', (data) => onKick(data))
client.on('disconnect', (data) => onKick(data, true))
// Sonar's success kick is exactly: "You have successfully passed the verification." /
// "You are now able to play on the server when you reconnect." Negative kicks must NEVER
// count as passes: the old /verified|success|passed|complete/ regex false-passed on
// "Your IP address is currently being verified." (see FIXLOG F-33).
const PASS_KICK = /successfully passed the verification|now able to play|has been verified successfully|verification successful/i
const NEG_KICK = /too fast|try again|wait|already|being verified|queued|failed|blacklist|unsupported|not verified|denied|invalid/i
function isPassKick (s) { return PASS_KICK.test(String(s)) && !NEG_KICK.test(String(s)) }

function onKick (data, isDisc) {
  const vals = [...JSON.stringify(data).matchAll(/"?(?:text|value)"?\s*:\s*"([^"]*)"/g)].map((m) => m[1])
  console.log(isDisc ? '[DISC]' : '[KICK]', vals.join(' | ').slice(0, 300))
  if (isPassKick(JSON.stringify(data))) {
    console.log('VERIFICATION PASSED - exiting 42')
    setTimeout(() => process.exit(42), 300)
  }
}
client.on('error', (e) => console.log('[ERR]', e && e.message))

setTimeout(() => { console.log('[..] 75s timeout'); process.exit(1) }, 75000)
