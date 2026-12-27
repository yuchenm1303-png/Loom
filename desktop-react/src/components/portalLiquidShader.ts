/* The optics of the lens: a glass pill over a copy of the page. Our own code,
 * written to a description of the wanted look and measurements of it;
 * wg.smirel.com draws its lens with the same. portalLiquidOptics.ts feeds it. */

export const liquidVertexShader = `
attribute vec2 a_position;
attribute vec2 a_uv;  // 0..1 across the view, from its top left
varying vec2 v_uv;
void main() {
  gl_Position = vec4(a_position, 0.0, 1.0);
  v_uv = a_uv;
}
`;

export const liquidFragmentShader = `
// A glass pill over a copy of the page. The page looks pulled in toward the rim, red and blue
// part company there, a thin white veil lies over it all, and the outline is crisp but smooth.

#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

uniform sampler2D u_page;
uniform vec2 u_view, u_center, u_size, u_fringe;
uniform float u_reach, u_ratio;
uniform float u_pixel;  // one canvas pixel in device pixels: 0.5 while it is drawn twice as fine
varying vec2 v_uv;

const float EDGE = 0.015;   // the outline fades out over this part of half the shorter side
const float BEND = 0.1155;  // how tightly the bending keeps to the rim, per CSS pixel of half the shorter side

float radius;  // half the shorter side: the radius of the round ends
vec2 core;     // the pill is all that lies within radius of a line: half its length, per axis
float power;   // bending = u_reach * (distance from that line / radius) ^ power

// The lens at one point of the view (device pixels): premultiplied colour and coverage.
vec4 lens(vec2 at) {
  vec2 p = at - u_center;
  vec2 q = p - clamp(p, -core, core);  // from the nearest point of the core line
  float len = length(q);
  float r = len / radius;              // 0 on the core line, 1 on the outline
  float alpha = smoothstep(0.0, EDGE, 1.0 - r);
  if (alpha <= 0.0) return vec4(0.0);

  // Bending: the page is seen from further in, straight across the outline. Far at the rim,
  // hardly at all in the middle.
  vec2 src = at - q / max(len, 1e-4) * (u_reach * pow(r, power));

  // Colour separation: red and blue are read to either side of green, along the outline's normal
  // mirrored top to bottom, more so toward the rim. Below 1/1000 of the view there is none.
  vec2 split = u_fringe * vec2(q.x, -q.y) / radius;
  vec3 colour = texture2D(u_page, src / u_view).rgb;
  float size = length(split / u_view);
  float amount = clamp(1.0 + (1.0 - 0.001 / max(size, 1e-6)) * len, 0.0, 1.0);  // one device pixel
  split *= amount;
  if (amount > 0.0) {
    colour.r = texture2D(u_page, (src + split) / u_view).r;
    colour.b = texture2D(u_page, (src - split) / u_view).b;
  }
  return vec4(mix(colour, vec3(1.0), 0.05) * alpha, alpha);  // 5 % veil
}

void main() {
  vec2 half_size = 0.5 * u_size;
  radius = max(min(half_size.x, half_size.y), 0.001);
  core = max(half_size - radius, 0.0);
  power = BEND * radius / u_ratio;

  vec2 at = v_uv * u_view, p = at - u_center;
  float len = length(p - clamp(p, -core, core));
  float depth = radius - len;
  if (depth < -u_pixel) { gl_FragColor = vec4(0.0); return; }

  // Smoothing is needed in two places only: where the rim squeezes the page (what is seen moves
  // faster than the pixel, mirrored) and along the outline. Elsewhere one sample keeps the
  // picture as crisp as the page itself. open grows gradually from 0 to 1, so nothing pops.
  float speed = abs(1.0 - power * u_reach * pow(max(len / radius, 1e-4), power - 1.0) / radius);
  float open = max(clamp(5.0 * (speed - 1.0), 0.0, 1.0),
                   clamp(2.0 * (EDGE * radius + 0.75 - depth), 0.0, 1.0));
  if (open <= 0.0) { gl_FragColor = lens(at); return; }

  // Four samples of a rotated grid inside the canvas pixel: a straight edge meets them at four
  // different distances, so stair steps and jagged glints become smooth ramps, without blur.
  float s = open * u_pixel / 8.0;
  gl_FragColor = 0.25 * (lens(at + s * vec2(-3.0, -1.0)) + lens(at + s * vec2(1.0, -3.0)) +
                         lens(at + s * vec2(3.0, 1.0)) + lens(at + s * vec2(-1.0, 3.0)));
}
`;
