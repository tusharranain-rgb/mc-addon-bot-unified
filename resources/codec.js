'use strict'
// ============================================================
//  sonar-bypass v2 :: codec
//  Dynamic Minecraft protocol resolver + packet encoder.
//
//  Everything is derived from minecraft-data for the target
//  version, so packet IDs, field layouts and field counts adapt
//  automatically across versions. No hardcoded IDs, no hand
//  rolled byte layouts.
//
//  Usage:
//    const { Codec } = require('./codec')
//    const c = new Codec('1.20.4')
//    c.id('configuration', 'toServer', 'settings')      // -> number
//    c.name('play', 'toClient', 0x2b)                   // -> 'player_input'
//    c.fields('configuration', 'toServer', 'settings')  // -> [{name,type}]
//    c.encode('configuration', 'toServer', 'settings', {...}) // -> Buffer
// ============================================================

const NODE_PATH_HINT = process.env.MCDATA_PATH || '/opt/mineflayer/node_modules/minecraft-data'
let md
try {
  md = require('minecraft-data')
} catch (e) {
  md = require(NODE_PATH_HINT)
}

function readVarInt (buf, off) {
  let n = 0, s = 0, i = off
  while (i < buf.length) {
    const b = buf[i++]
    n |= (b & 0x7f) << s
    if ((b & 0x80) === 0) return { value: n >>> 0, bytes: i - off }
    s += 7
    if (s > 35) return null
  }
  return null
}
function readVarLong (buf, off) {
  let n = 0n, s = 0n, i = off
  while (i < buf.length) {
    const b = buf[i++]
    n |= BigInt(b & 0x7f) << s
    if ((b & 0x80) === 0) return { value: n, bytes: i - off }
    s += 7n
    if (s > 70n) return null
  }
  return null
}

// ---------- low level writers ----------
function varint (n) {
  n = Number(n) >>> 0
  const out = []
  while (n & ~0x7f) {
    out.push((n & 0x7f) | 0x80)
    n >>>= 7
  }
  out.push(n)
  return Buffer.from(out)
}
function varlong (n) {
  let v = BigInt(n)
  const out = []
  while ((v & ~0x7fn) !== 0n) {
    out.push(Number(v & 0x7fn) | 0x80)
    v >>= 7n
  }
  out.push(Number(v))
  return Buffer.from(out)
}

// ---------- generic value encoders ----------
function encI8 (v) { const b = Buffer.alloc(1); b.writeInt8(v | 0); return b }
function encU8 (v) { const b = Buffer.alloc(1); b.writeUInt8((v | 0) & 0xff); return b }
function encI16 (v) { const b = Buffer.alloc(2); b.writeInt16BE(v | 0); return b }
function encU16 (v) { const b = Buffer.alloc(2); b.writeUInt16BE((v | 0) & 0xffff); return b }
function encI32 (v) { const b = Buffer.alloc(4); b.writeInt32BE(v | 0); return b }
function encU32 (v) { const b = Buffer.alloc(4); b.writeUInt32BE((v >>> 0)); return b }
function encI64 (v) { const b = Buffer.alloc(8); b.writeBigInt64BE(BigInt(v)); return b }
function encU64 (v) { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(v)); return b }
function encF32 (v) { const b = Buffer.alloc(4); b.writeFloatBE(+v); return b }
function encF64 (v) { const b = Buffer.alloc(8); b.writeDoubleBE(+v); return b }
function encString (v) {
  const s = Buffer.from(String(v), 'utf8')
  return Buffer.concat([varint(s.length), s])
}
function encBool (v) { return Buffer.from([v ? 1 : 0]) }

// ------------------------------------------------------------
//  version resolution with fallback
//  minecraft-data ships data for released versions only; a brand
//  new protocol (e.g. 26.2 / proto 776) has no entry yet. In that
//  case we borrow the *nearest* known version's packet layout and
//  keep the real protocol number for the handshake.
// ------------------------------------------------------------
function nearestData (protocol) {
  const seen = new Map()
  const list = []
  for (const v of (md.supportedVersions && md.supportedVersions.pc) || []) {
    const d = md(v)
    if (d && d.protocol && d.version && !seen.has(d.version.version)) {
      seen.set(d.version.version, d)
      list.push(d)
    }
  }
  for (const d of Object.values(md.versions || {})) {
    if (d && d.version && d.protocol && !seen.has(d.version)) { seen.set(d.version, d); list.push(d) }
  }
  if (!list.length) throw new Error('minecraft-data has no versions at all')
  list.sort((a, b) => a.version.version - b.version.version)
  let chosen = list[0]
  for (const d of list) if (d.version.version <= protocol) chosen = d
  if (protocol < list[0].version.version) chosen = list[0]
  return chosen
}

class Codec {
  constructor (version, opts = {}) {
    this.version = version
    const exact = md(version)
    if (exact && exact.protocol && exact.version) {
      this.data = exact
      this.protocol = Number.isFinite(opts.protocol) ? opts.protocol : exact.version.version
      this.exact = true
    } else {
      if (!Number.isFinite(opts.protocol)) {
        throw new Error('no protocol for ' + version + ' (pass { protocol } for unknown versions)')
      }
      this.data = nearestData(opts.protocol)
      this.protocol = opts.protocol
      this.exact = false
    }
    this.proto = this.data.protocol
    // unified type registry (state types take priority, then top-level)
    this.types = {}
    for (const st of Object.keys(this.proto)) {
      const root = this.proto[st]
      if (!root || typeof root !== 'object') continue
      for (const dir of ['toServer', 'toClient']) {
        if (root[dir] && root[dir].types) Object.assign(this.types, root[dir].types)
      }
    }
    if (this.proto.types) Object.assign(this.types, this.proto.types)
  }

  _stateRoot (state) {
    return this.proto[state] || this.proto[state === 'configuration' ? 'configuration' : state]
  }

  /** resolve a named custom type within a state/direction context first */
  _resolveType (name, ctx) {
    if (ctx) {
      const root = this._stateRoot(ctx.state)
      if (root && root[ctx.dir] && root[ctx.dir].types && root[ctx.dir].types[name]) {
        return root[ctx.dir].types[name]
      }
    }
    if (this.proto.types && this.proto.types[name]) return this.proto.types[name]
    return this.types[name]
  }

  /** packet name -> numeric id */
  id (state, dir, name) {
    const root = this._stateRoot(state)
    if (!root || !root[dir] || !root[dir].types || !root[dir].types.packet) return undefined
    const arr = root[dir].types.packet[1]
    const nf = arr.find((f) => f.name === 'name')
    for (const [idHex, n] of Object.entries(nf.type[1].mappings)) {
      if (n === name) return parseInt(idHex, 16)
    }
    return undefined
  }

  /** numeric id -> packet name */
  name (state, dir, id) {
    const root = this._stateRoot(state)
    if (!root || !root[dir] || !root[dir].types || !root[dir].types.packet) return undefined
    const arr = root[dir].types.packet[1]
    const nf = arr.find((f) => f.name === 'name')
    return nf.type[1].mappings['0x' + id.toString(16).padStart(2, '0')]
  }

  /** packet name -> type name (e.g. 'settings' -> 'packet_common_settings') */
  _packetTypeName (state, dir, name) {
    const root = this._stateRoot(state)
    if (!root || !root[dir] || !root[dir].types || !root[dir].types.packet) return undefined
    const arr = root[dir].types.packet[1]
    const params = arr.find((f) => f.name === 'params')
    if (!params || params.type[0] !== 'switch') return undefined
    return params.type[1].fields[name]
  }

  /** packet name -> field definitions [{name,type}] */
  fields (state, dir, name) {
    const tn = this._packetTypeName(state, dir, name)
    if (!tn) return null
    const def = this._resolveType(tn, { state, dir })
    if (!def) return null
    return def[1]
  }

  /** encode a single field value for a given protocol type descriptor */
  _enc (type, value, ctx) {
    if (typeof type === 'string') return this._encPrim(type, value, ctx)
    if (Array.isArray(type)) {
      const kind = type[0]
      switch (kind) {
        case 'mapper': {
          const spec = type[1]
          let v = value
          if (typeof v === 'string') {
            const hit = Object.entries(spec.mappings).find(([, n]) => n === v)
            v = hit ? parseInt(hit[0], 16) : 0
          }
          return this._enc(spec.type, v, ctx)
        }
        case 'option':
          return value === undefined || value === null
            ? Buffer.from([0])
            : Buffer.concat([Buffer.from([1]), this._enc(type[1], value, ctx)])
        case 'container':
          return this._encContainer(type[1], value || {}, ctx)
        case 'switch': {
          const spec = type[1]
          const key = value && value[spec.compareTo] !== undefined ? value[spec.compareTo] : value
          const branch = spec.fields[key] || spec.default
          if (!branch) return Buffer.alloc(0)
          return this._enc(branch, value, ctx)
        }
        case 'array': {
          const spec = type[1]
          const list = value || []
          const count = spec.count !== undefined
            ? this._enc(spec.countType || 'varint', spec.count, ctx)
            : this._enc(spec.countType || 'varint', list.length, ctx)
          return Buffer.concat([count, ...list.map((v) => this._enc(spec.type, v, ctx))])
        }
        case 'bitflags': {
          const spec = type[1]
          let v = value
          if (v && typeof v === 'object') {
            v = 0
            ;(spec.flags || []).forEach((flag, i) => { if (value[flag]) v |= (1 << i) })
          }
          return this._enc(spec.type || 'u8', v || 0, ctx)
        }
        case 'bitfield': {
          const fields = type[1]
          const total = fields.reduce((s, f) => s + f.size, 0)
          const nbytes = Math.ceil(total / 8)
          let v = 0n
          if (value && typeof value === 'object') {
            let shift = total
            for (const f of fields) {
              shift -= f.size
              let val = BigInt(value[f.name] || 0)
              if (val < 0n) val = (1n << BigInt(f.size)) + val
              v |= (val & ((1n << BigInt(f.size)) - 1n)) << BigInt(shift)
            }
          } else {
            v = BigInt(value || 0)
          }
          const b = Buffer.alloc(nbytes)
          for (let i = nbytes - 1; i >= 0; i--) { b[i] = Number(v & 0xffn); v >>= 8n }
          return b
        }
        case 'buffer':
          return Buffer.isBuffer(value) ? value : Buffer.alloc(0)
        case 'count':
          return Buffer.alloc(0)
        default:
          throw new Error('unsupported wrapper type: ' + JSON.stringify(type))
      }
    }
    throw new Error('unsupported type: ' + JSON.stringify(type))
  }

  _encPrim (type, value, ctx) {
    switch (type) {
      case 'void': return Buffer.alloc(0)
      case 'varint': return varint(value)
      case 'varlong': return varlong(value)
      case 'i8': return encI8(value)
      case 'u8': return encU8(value)
      case 'i16': return encI16(value)
      case 'u16': return encU16(value)
      case 'i32': return encI32(value)
      case 'u32': return encU32(value)
      case 'i64': return encI64(value)
      case 'u64': return encU64(value)
      case 'f32': return encF32(value)
      case 'f64': return encF64(value)
      case 'bool': return encBool(value)
      case 'string': return encString(value)
      case 'restBuffer': return Buffer.isBuffer(value) ? value : Buffer.from(String(value == null ? '' : value), 'utf8')
      case 'buffer': return Buffer.isBuffer(value) ? value : Buffer.alloc(0)
      case 'UUID': return Buffer.isBuffer(value) && value.length === 16 ? value : Buffer.alloc(16)
      default: {
        // named custom type
        const def = this._resolveType(type, ctx)
        if (def) return this._enc(def, value, ctx)
        throw new Error('unsupported primitive: ' + type)
      }
    }
  }

  _encContainer (fields, values, ctx) {
    const parts = []
    for (const f of fields) {
      parts.push(this._enc(f.type, values[f.name], ctx))
    }
    return Buffer.concat(parts)
  }

  /** encode a full packet body (no framing, no id) */
  encode (state, dir, name, values = {}) {
    const typeName = this._packetTypeName(state, dir, name)
    if (!typeName) throw new Error(`unknown packet ${state}/${dir}/${name} for ${this.version}`)
    const def = this._resolveType(typeName, { state, dir })
    const fields = def[1]
    return this._encContainer(fields, values, { state, dir })
  }

  /** encode a full packet body, prefixed by its varint id */
  encodeWithId (state, dir, name, values = {}) {
    const id = this.id(state, dir, name)
    if (id === undefined) throw new Error(`unknown packet id ${state}/${dir}/${name}`)
    return Buffer.concat([varint(id), this.encode(state, dir, name, values)])
  }

  /** default (vanilla-like) values for a packet's fields */
  defaults (state, dir, name) {
    const fields = this.fields(state, dir, name)
    if (!fields) return null
    const out = {}
    for (const f of fields) out[f.name] = this._defaultFor(f.type, { state, dir })
    return out
  }

  _defaultFor (type, ctx) {
    if (typeof type === 'string') {
      if (['varint', 'varlong', 'i8', 'u8', 'i16', 'u16', 'i32', 'u32', 'i64', 'u64', 'f32', 'f64'].includes(type)) return 0
      if (type === 'bool') return false
      if (type === 'string') return ''
      if (type === 'restBuffer' || type === 'buffer') return Buffer.alloc(0)
      const def = this._resolveType(type, ctx)
      if (def) return this._defaultFor(def, ctx)
      return 0
    }
    if (Array.isArray(type)) {
      const kind = type[0]
      if (kind === 'mapper') { const first = Object.values(type[1].mappings)[0]; return first }
      if (kind === 'option') return null
      if (kind === 'container') { const o = {}; for (const f of type[1]) o[f.name] = this._defaultFor(f.type, ctx); return o }
      if (kind === 'switch') { const first = Object.values(type[1].fields)[0]; return this._defaultFor(first, ctx) }
      if (kind === 'array') return []
      if (kind === 'bitflags') return 0
    }
    return 0
  }

  // ---------- decoding (mirror of the encoder) ----------
  decode (state, dir, name, buf) {
    const typeName = this._packetTypeName(state, dir, name)
    if (!typeName) throw new Error(`unknown packet ${state}/${dir}/${name}`)
    const def = this._resolveType(typeName, { state, dir })
    const ctx = { state, dir }
    return this._decContainer(def[1], buf, 0, ctx, {}).value
  }

  _dec (type, buf, off, ctx, values) {
    if (typeof type === 'string') return this._decPrim(type, buf, off, ctx)
    const kind = type[0]
    switch (kind) {
      case 'mapper': {
        const r = this._dec(type[1].type, buf, off, ctx)
        const key = '0x' + Number(r.value).toString(16).padStart(2, '0')
        const name = type[1].mappings[key] !== undefined ? type[1].mappings[key] : r.value
        return { value: name, offset: r.offset }
      }
      case 'option': {
        if (buf[off] === 0) return { value: null, offset: off + 1 }
        return this._dec(type[1], buf, off + 1, ctx)
      }
      case 'container':
        return this._decContainer(type[1], buf, off, ctx, values || {})
      case 'switch': {
        const spec = type[1]
        const key = values ? values[spec.compareTo] : undefined
        const branch = spec.fields[key] || spec.default
        if (!branch) return { value: undefined, offset: off }
        return this._dec(branch, buf, off, ctx, values)
      }
      case 'array': {
        const spec = type[1]
        let count, o = off
        if (spec.count !== undefined) { count = spec.count } else {
          const r = this._dec(spec.countType || 'varint', buf, o, ctx)
          count = r.value; o = r.offset
        }
        const arr = []
        for (let i = 0; i < count; i++) { const r = this._dec(spec.type, buf, o, ctx); arr.push(r.value); o = r.offset }
        return { value: arr, offset: o }
      }
      case 'bitflags': {
        const r = this._dec(type[1].type || 'u8', buf, off, ctx)
        return { value: r.value, offset: r.offset }
      }
      case 'bitfield': {
        const fields = type[1]
        const total = fields.reduce((s, f) => s + f.size, 0)
        const nbytes = Math.ceil(total / 8)
        let v = 0n
        for (let i = 0; i < nbytes; i++) v = (v << 8n) | BigInt(buf[off + i])
        const out = {}
        let shift = total
        for (const f of fields) {
          shift -= f.size
          let val = Number((v >> BigInt(shift)) & ((1n << BigInt(f.size)) - 1n))
          if (f.signed && (val & (1 << (f.size - 1)))) val -= (1 << f.size)
          out[f.name] = val
        }
        return { value: out, offset: off + nbytes }
      }
      case 'buffer':
      case 'restBuffer':
        return { value: buf.slice(off), offset: buf.length }
      case 'count':
        return { value: 0, offset: off }
      default:
        throw new Error('unsupported decode wrapper ' + JSON.stringify(type))
    }
  }

  _decPrim (type, buf, off, ctx) {
    switch (type) {
      case 'void': return { value: undefined, offset: off }
      case 'varint': { const r = readVarInt(buf, off); return r ? { value: r.value, offset: off + r.bytes } : { value: 0, offset: off } }
      case 'varlong': { const r = readVarLong(buf, off); return r ? { value: r.value, offset: off + r.bytes } : { value: 0, offset: off } }
      case 'i8': return { value: buf.readInt8(off), offset: off + 1 }
      case 'u8': return { value: buf.readUInt8(off), offset: off + 1 }
      case 'i16': return { value: buf.readInt16BE(off), offset: off + 2 }
      case 'u16': return { value: buf.readUInt16BE(off), offset: off + 2 }
      case 'i32': return { value: buf.readInt32BE(off), offset: off + 4 }
      case 'u32': return { value: buf.readUInt32BE(off), offset: off + 4 }
      case 'i64': return { value: buf.readBigInt64BE(off), offset: off + 8 }
      case 'u64': return { value: buf.readBigUInt64BE(off), offset: off + 8 }
      case 'f32': return { value: buf.readFloatBE(off), offset: off + 4 }
      case 'f64': return { value: buf.readDoubleBE(off), offset: off + 8 }
      case 'bool': return { value: buf[off] !== 0, offset: off + 1 }
      case 'string': {
        const r = readVarInt(buf, off); const len = r ? r.value : 0; const o = (r ? off + r.bytes : off)
        return { value: buf.slice(o, o + len).toString('utf8'), offset: o + len }
      }
      case 'restBuffer':
      case 'buffer': return { value: buf.slice(off), offset: buf.length }
      case 'UUID': return { value: buf.slice(off, off + 16), offset: off + 16 }
      default: {
        const def = this._resolveType(type, ctx)
        if (def) return this._dec(def, buf, off, ctx, {})
        return { value: undefined, offset: off }
      }
    }
  }

  _decContainer (fields, buf, off, ctx, values) {
    const out = values || {}
    let o = off
    for (const f of fields) {
      const r = this._dec(f.type, buf, o, ctx, out)
      out[f.name] = r.value
      o = r.offset
    }
    return { value: out, offset: o }
  }
}

module.exports = { Codec, varint, varlong }

// ---------- self test / CLI ----------
if (require.main === module) {
  const v = process.argv[2] || '1.20.4'
  const c = new Codec(v)
  console.log('version', v)
  for (const [state, dir, name] of [
    ['configuration', 'toServer', 'settings'],
    ['configuration', 'toServer', 'finish_configuration'],
    ['play', 'toServer', 'vehicle_move'],
    ['play', 'toServer', 'position_look'],
    ['play', 'toServer', 'held_item_slot'],
    ['play', 'toServer', 'pong'],
    ['play', 'toServer', 'keep_alive'],
    ['play', 'toServer', 'arm_animation']
  ]) {
    const id = c.id(state, dir, name)
    const body = c.encode(state, dir, name, c.defaults(state, dir, name) || {})
    console.log(`${state}/${dir}/${name} id=0x${(id || 0).toString(16)} len=${body.length} ${body.toString('hex').slice(0, 40)}`)
  }
}
