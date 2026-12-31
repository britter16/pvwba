const radians = Math.PI / 180

// The predictor and both renderers use the same rectilinear lens.
export function fov(aspect) {
  const halfWidth = Math.tan(48 * radians) * Math.min(1.2, Math.sqrt(aspect / 1.5))
  return [halfWidth, halfWidth / aspect]
}

// Signed screen coordinates, +Y up, to equirectangular UV. Leave longitude
// unwrapped so the map can draw the outline across the panorama seam.
export function project(x, y, yaw, pitch, extent) {
  x *= extent[0]
  y *= extent[1]
  const sin = Math.sin(pitch * radians)
  const cos = Math.cos(pitch * radians)
  const latitude = (sin + y * cos) / Math.sqrt(1 + x * x + y * y)
  return [
    0.5 + yaw / 360 + Math.atan2(x, cos - y * sin) / (2 * Math.PI),
    0.5 - Math.asin(Math.max(-1, Math.min(1, latitude))) / Math.PI
  ]
}
