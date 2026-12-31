import { fov, project } from './projection.mjs'
export { fov, project }

const radians = Math.PI / 180

function resize(canvas, limit, density) {
  const { clientWidth, clientHeight } = canvas
  if (!clientWidth || !clientHeight) return false
  const scale = Math.min(density, limit / Math.max(clientWidth, clientHeight))
  const width = Math.max(1, Math.round(clientWidth * scale))
  const height = Math.max(1, Math.round(clientHeight * scale))
  if (canvas.width !== width) canvas.width = width
  if (canvas.height !== height) canvas.height = height
  return true
}

function createProjector(gl) {
  const program = gl.createProgram()
  function attach(type, source) {
    const shader = gl.createShader(type)
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    gl.attachShader(program, shader)
    gl.deleteShader(shader)
  }
  attach(
    gl.VERTEX_SHADER,
    `
    attribute vec2 position;
    varying vec2 screen;
    void main() {
      screen = position;
      gl_Position = vec4(position, 0., 1.);
    }`
  )
  attach(
    gl.FRAGMENT_SHADER,
    `
    precision highp float;
    varying vec2 screen;
    uniform sampler2D panorama;
    uniform vec2 extent;
    uniform vec2 angle;
    uniform float grid;
    uniform vec2 dimensions;
    void main() {
      vec2 ray = screen * extent;
      float c = cos(angle.y), s = sin(angle.y);
      float u = fract(.5 + angle.x + atan(ray.x, c - ray.y * s) / 6.28318531);
      float latitude = (s + ray.y * c) * inversesqrt(1. + dot(ray, ray));
      float v = .5 - asin(clamp(latitude, -1., 1.)) / 3.14159265;
      vec2 uv = vec2(u, v);
      vec3 color = texture2D(panorama, uv).rgb;
      vec2 tile = abs(fract(uv * dimensions) - .5);
      float line = smoothstep(.495, .5, max(tile.x, tile.y));
      gl_FragColor = vec4(mix(color, vec3(.761, .988, .329), line * grid), 1.);
    }`
  )
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const reason = gl.getProgramInfoLog(program)
    gl.deleteProgram(program)
    throw new Error(reason || 'Panorama shader unavailable')
  }
  gl.useProgram(program)
  // A single triangle covers the entire viewport.
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer())
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
  const position = gl.getAttribLocation(program, 'position')
  gl.enableVertexAttribArray(position)
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0)
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture())
  for (const axis of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) {
    gl.texParameteri(gl.TEXTURE_2D, axis, gl.CLAMP_TO_EDGE)
  }
  for (const filter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) {
    gl.texParameteri(gl.TEXTURE_2D, filter, gl.LINEAR)
  }
  const extent = gl.getUniformLocation(program, 'extent')
  const angle = gl.getUniformLocation(program, 'angle')
  const lines = gl.getUniformLocation(program, 'grid')
  const dimensions = gl.getUniformLocation(program, 'dimensions')
  return (frame, yaw, pitch, grid, columns = 8) => {
    if (frame) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame)
    if (!resize(gl.canvas, 2200, Math.min(2, window.devicePixelRatio || 1))) return
    const { width, height } = gl.canvas
    gl.viewport(0, 0, width, height)
    gl.uniform2f(extent, ...fov(width / height))
    gl.uniform2f(angle, (yaw % 360) / 360, pitch * radians)
    gl.uniform1f(lines, Number(grid))
    gl.uniform2f(dimensions, columns, columns / 2)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }
}

// Without WebGL, cache the source pixel for each screen pixel until the
// camera moves. Reading one reduced panorama bounds memory on phones.
function canvasProjector(canvas) {
  const source = document.createElement('canvas')
  source.width = 1536
  source.height = 768
  const input = source.getContext('2d', { willReadFrequently: true })
  const output = canvas.getContext('2d', { alpha: false })
  if (!input || !output) throw new Error('Canvas unavailable')
  let pixels, camera, lookup, image
  const lime = new Uint32Array(new Uint8Array([194, 252, 84, 255]).buffer)[0]
  return (frame, yaw, pitch, grid, columns = 8) => {
    if (frame) {
      input.drawImage(frame, 0, 0, source.width, source.height)
      pixels = new Uint32Array(input.getImageData(0, 0, source.width, source.height).data.buffer)
    }
    if (!pixels || !resize(canvas, 800, 1)) return
    const { width, height } = canvas
    const key = [width, height, yaw, pitch, grid, columns].join(',')
    if (key !== camera) {
      camera = key
      image = output.createImageData(width, height)
      lookup = new Int32Array(width * height)
      const extent = fov(width / height)
      for (let row = 0; row < height; row++) {
        const y = 1 - (2 * (row + 0.5)) / height
        for (let col = 0; col < width; col++) {
          const x = (2 * (col + 0.5)) / width - 1
          const [u, v] = project(x, y, yaw, pitch, extent)
          const sx = Math.floor((u - Math.floor(u)) * source.width)
          const sy = Math.min(source.height - 1, Math.floor(v * source.height))
          const line =
            grid &&
            ((sx * columns) % source.width < columns || (sy * columns) % source.width < columns)
          lookup[row * width + col] = line ? -1 : sy * source.width + sx
        }
      }
    }
    const target = new Uint32Array(image.data.buffer)
    for (let i = 0; i < target.length; i++) target[i] = lookup[i] < 0 ? lime : pixels[lookup[i]]
    output.putImageData(image, 0, 0)
  }
}

export function viewer(canvas) {
  const gl = canvas.getContext('webgl', { alpha: false, antialias: false, depth: false })
  if (!gl) return { canvas, draw: canvasProjector(canvas) }
  let render
  try {
    // The initial still is 3072 × 1536, larger than the playback video.
    if (gl.getParameter(gl.MAX_TEXTURE_SIZE) < 3072) throw new Error('Texture limit')
    render = createProjector(gl)
  } catch {
    // A canvas with an existing WebGL context cannot be switched to 2D.
    const replacement = canvas.cloneNode(false)
    canvas.replaceWith(replacement)
    return { canvas: replacement, draw: canvasProjector(replacement) }
  }
  canvas.addEventListener('webglcontextlost', (event) => {
    event.preventDefault()
    render = null
  })
  canvas.addEventListener('webglcontextrestored', () => {
    render = createProjector(gl)
  })
  return { canvas, draw: (...args) => render?.(...args) }
}
