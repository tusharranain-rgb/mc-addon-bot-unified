#!/usr/bin/env node
'use strict'
// ============================================================
//  sonar-bypass v2 :: dynamic Sonar bypass - mineflayer port
//  (bypass-mineflayer.js)
//
//  Same verified bypass as bypass-dynamic.js, packaged
//  for the mineflayer toolchain:
//
//  - minecraft-protocol's `createClient` (the client mineflayer
//    is built on) is used for the handshake + login only.
//  - every configuration/play reply is emitted RAW through the
//    codec, which is what lets us answer Sonar's hidden checks.
//  - all library auto-replies are blocked via the client.write
//    override (settings, client_information, custom_payload,
//    brand, pong, finish_configuration, keep_alive,
//    teleport_confirm, accept_teleportation, position,
//    position_look, arm_animation, held_item_slot, vehicle_move,
//    steer_boat, paddle_boat, player_input).
//
//  Run:
//    USERNAME=.. HOST=.. PORT=.. VERSION=1.20.4 \
//      node bypass-mf.js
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
const UNAME = process.env.USERNAME || 'dybotmf'
const VERSION = process.env.VERSION || '1.20.4'
const BRAND_MODE = process.env.BRAND_MODE || 'sync'
const TIMEOUT_MS = parseInt(process.env.TIMEOUT_MS || '75000', 10)

const codec = new Codec(VERSION)
const cb = (s, n) => codec.id(s, 'toClient', n)
const sb = (s, n) => codec.id(s, 'toServer', n)

// resolve the Sonar-side block-height table for this client build
const SONAR_VER = VERSION_MAP[String(codec.data.version.version)]
const HEIGHTS = (SONAR_VER && BLOCK_HEIGHTS[SONAR_VER]) || {}
const BLOCKS_BY_STATE = codec.data.blocksByStateId || {}
const blockName = (stateId) => (BLOCKS_BY_STATE[stateId] ? BLOCKS_BY_STATE[stateId].name : null)
console.log(`[*] version ${VERSION} (proto ${codec.data.version.version} -> sonar ${SONAR_VER}) block states: ${Object.keys(HEIGHTS).length}`)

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
  // play clientbound
  cbPing: cb('play', 'ping'),
  cbHeld: cb('play', 'held_item_slot'),
  cbAnim: cb('play', 'animation'),
  cbMbc: cb('play', 'multi_block_change'),
  cbKa: cb('play', 'keep_alive'),
  cbPos: cb('play', 'position'),
  // play serverbound
  sbPong: sb('play', 'pong'),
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
const PROTO = codec.data.version.version
const VEHICLE_INPUT_ON_LOOK = PROTO >= 768
const MIN_VEHICLE_PACKETS = 2 // config: verification.checks.vehicle.minimum-packets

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
  const vals = codec.defaults('configuration', 'toServer', 'settings') || {}
  Object.assign(vals, {
    locale: 'en_us', viewDistance: 10, chatFlags: 0, chatColors: true,
    skinParts: 0x7f, mainHand: 1, enableTextFiltering: false, enableServerListing: false
  })
  return codec.encode('configuration', 'toServer', 'settings', vals)
}
function brandPayload () {
  const brand = Buffer.from('vanilla', 'utf8')
  return codec.encode('configuration', 'toServer', 'custom_payload', {
    channel: 'minecraft:brand',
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
  return codec.encode('play', 'toServer', 'vehicle_move', { x, y, z, yaw: 0, pitch: 0, onGround: false })
}
function lookPayload () {
  return codec.encode('play', 'toServer', 'look', { yaw: 0, pitch: 0, onGround: false })
}
function inputPayload () {
  if (ID.sbInput !== undefined) {
    return codec.encode('play', 'toServer', 'player_input', { inputs: { forward: true } })
  }
  return codec.encode('play', 'toServer', 'steer_vehicle', { sideways: 0, forward: 0, jump: 0 })
}

// ============================================================
//  connect - library client does handshake/login only
// ============================================================
const client = mc.createClient({
  host: HOST, port: PORT, username: UNAME,
  version: VERSION, auth: 'off', brand: 'vanilla', connectTimeout: 60000
})

const sendRaw = (id, body) => {
  if (id === undefined) return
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
      handleServerbound(id, body)
    }
  })
})

function handleServerbound (id, body) {
  // ---- login success -> enter configuration ----
  if (phase === 'login' && id === cb('login', 'success')) {
    phase = 'configuration'
    // vanilla sends client information + brand right away
    if (!cfgSent) {
      cfgSent = true
      sendRaw(ID.sbSettings, settingsPayload())
      if (BRAND_MODE === 'sync') sendRaw(ID.sbBrand, brandPayload())
      else setTimeout(() => sendRaw(ID.sbBrand, brandPayload()), parseInt(BRAND_MODE, 10) || 30)
      console.log('[+] config: settings + brand sent')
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

  // ---- play: hidden protocol checks ----
  if (id === ID.cbPing && body.length >= 4) {
    const tid = body.readInt32BE(0)
    if (tid !== lastTx) {
      lastTx = tid
      sendRaw(ID.sbPong, codec.encode('play', 'toServer', 'pong', { id: tid }))
      console.log('[proto] ping echoed id=' + tid)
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
    sendRaw(ID.sbSwing, codec.encode('play', 'toServer', 'arm_animation', { hand: 0 }))
    protoDone = true
    console.log('[proto] swing -> reply')
    return
  }
  if (id === ID.cbMbc && body.length >= 10) {
    try {
      // decode with the protocol definition instead of hand-parsing
      const mbc = codec.decode('play', 'toClient', 'multi_block_change', body)
      const rec = mbc.records && mbc.records[0]
      if (rec !== undefined) {
        const stateId = rec >>> 12 // global-palette block state id lives in the high bits
        if (HEIGHTS[stateId] !== undefined) blockH = HEIGHTS[stateId]
        console.log('[mbc] raw=' + rec + ' stateId=' + stateId + ' blockH=' + blockH +
          (blockName(stateId) ? ' (' + blockName(stateId) + ')' : ''))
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
    sendRaw(ID.sbTele, codec.encode('play', 'toServer', 'teleport_confirm', { teleportId }))
    if (telY1 === null) {
      telY1 = y
      console.log('[tele] 1st y=' + y)
      sendRaw(ID.sbPos, posLook(y))
      tickEnd()
    } else if (telY2 === null && y !== telY1) {
      telY2 = y
      spawnY = telY1 + telY2
      console.log('[tele] 2nd y=' + y + ' spawnY=' + spawnY.toFixed(2))
      setTimeout(() => {
        sendRaw(ID.sbPos, posLook(spawnY + 0.0001))
        sendRaw(ID.sbPos, posLook(spawnY))
        tickEnd()
        setTimeout(startGravity, 150)
      }, 60)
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
    sendRaw(ID.sbVehicle, vehMove(vY))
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
function onKick (data, isDisc) {
  const vals = [...JSON.stringify(data).matchAll(/" (?:text|value) ":"([^"]*)"/g)].map((m) => m[1])
  console.log(isDisc ? '[DISC]' : '[KICK]', vals.join(' | ').slice(0, 300))
  if (/verified|success|passed|complete/i.test(JSON.stringify(data))) {
    console.log('VERIFICATION PASSED - exiting 42')
    setTimeout(() => process.exit(42), 300)
  }
}
client.on('error', (e) => console.log('[ERR]', e && e.message))

setTimeout(() => { console.log('[..] ' + Math.round(TIMEOUT_MS / 1000) + 's timeout'); process.exit(1) }, TIMEOUT_MS)
