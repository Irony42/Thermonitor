// GLSL of the land (WebGL 2). Geometry constants come from the model, so both sides agree.

import { DEPTH, NT, T0 } from './coulee-model.js';

/* The multisample buffer holds compressed light, so that very bright edges are still smoothed. */
export const SQUASH_GLSL = `
vec3 squash(vec3 c){ return c/(1.+max(c.r,max(c.g,c.b))); }
vec3 unsquash(vec3 c){ return c/max(.08, 1.-max(c.r,max(c.g,c.b))); }`;

export const FULL_VS = `
out vec2 vUv;
void main(){ vec2 p = vec2((gl_VertexID<<1)&2, gl_VertexID&2); vUv = p; gl_Position = vec4(p*2.-1., 0., 1.); }`;

/* Tileable noise, computed once: r fbm, g distance to a cell border (cracks), b cell value, a fine fbm. */
export const NOISE_FS = `
in vec2 vUv; out vec4 o;
float h(vec2 p){ p = fract(p*vec2(.1031,.1030)); p += dot(p, p.yx+33.33); return fract((p.x+p.y)*p.x); }
float vn(vec2 p, float per){ vec2 i = floor(p), f = fract(p); f = f*f*(3.-2.*f);
  vec2 a = mod(i, per), b = mod(i+1., per);
  return mix(mix(h(a), h(vec2(b.x,a.y)), f.x), mix(h(vec2(a.x,b.y)), h(b), f.x), f.y); }
float fbm(vec2 uv, float base){ float s = 0., a = .5, f = base; for(int i=0;i<5;i++){ s += a*vn(uv*f, f); f *= 2.; a *= .5; } return s; }
void main(){
  vec2 uv = vUv;
  vec2 warp = vec2(fbm(uv+.13, 8.), fbm(uv+.57, 8.)) - .48;
  const float N = 9.;
  vec2 p = (uv + warp*.09)*N, i = floor(p), f = fract(p);
  float d1 = 9., d2 = 9., id = 0.; vec2 r1 = vec2(0.), r2 = vec2(0.);
  for(int y=-2;y<=2;y++) for(int x=-2;x<=2;x++){
    vec2 g = vec2(x,y), c = mod(i+g, N);
    vec2 r = g + vec2(h(c+3.1), h(c+7.7))*.9 - f;
    float d = dot(r,r);
    if(d < d1){ d2 = d1; r2 = r1; d1 = d; r1 = r; id = h(c+11.3); }
    else if(d < d2){ d2 = d; r2 = r; }
  }
  float edge = dot(.5*(r1+r2), normalize(r2-r1));
  o = vec4(fbm(uv, 6.), clamp(edge*1.6, 0., 1.), id, fbm(uv+.31, 32.));
}`;

/* Rock relief: slopes of the noise height, computed once (smoother than screen derivatives). */
export const SLOPE_FS = `
in vec2 vUv; out vec4 o; uniform sampler2D uTex;
float H(vec2 uv){ vec4 n = textureLod(uTex, uv, 0.); return n.r*.17 + smoothstep(0.,.24,n.g)*.05; }
void main(){
  const float e = 1.5/1024.;
  vec2 g = vec2(H(vUv+vec2(e,0.)) - H(vUv-vec2(e,0.)), H(vUv+vec2(0.,e)) - H(vUv-vec2(0.,e))) / (2.*e*4.);
  o = vec4(clamp(g/8.+.5, 0., 1.), 0., 1.);
}`;

/* Shared GLSL: ridge temperature from the history texture, and incandescence. */
export const DATA_GLSL = `
uniform sampler2D uData;
uniform float uLaneX[96], uNowT[96];
uniform float uIdxFront, uIdxPerZ, uH;
float tempAt(int l, float z){
  float idx = clamp(uIdxFront + z*uIdxPerZ, 0., ${NT - 1}.);
  int i = int(floor(idx)); float f = idx - float(i);
  float v = mix(texelFetch(uData, ivec2(i,l), 0).r, texelFetch(uData, ivec2(min(i+1, ${NT - 1}), l), 0).r, f);
  return mix(v, uNowT[l], smoothstep(-.5, 0., z));
}
float altOf(float t){ return max(0., t - ${T0}.) / ${100 - T0}. * uH; }`;

/* Black-body-like ramp, in linear light above 1 so that bloom and tone mapping whiten it. */
export const HEAT_GLSL = `
vec3 incand(float t){
  vec3 c = vec3(0.);
  c = mix(c, vec3(.10,.003,.000), smoothstep(52., 62., t));
  c = mix(c, vec3(.42,.014,.001), smoothstep(62., 71., t));
  c = mix(c, vec3(.95,.060,.002), smoothstep(71., 79., t));
  c = mix(c, vec3(1.70,.230,.004), smoothstep(79., 87., t));
  c = mix(c, vec3(2.70,.700,.018), smoothstep(87., 95., t));
  c = mix(c, vec3(4.20,1.90,.22), smoothstep(95., 104., t));
  c = mix(c, vec3(6.0,4.2,1.7), smoothstep(104., 116., t));
  return c;
}`;

/* Rock around the ridges: rough, cut by gullies that cross several of them, never above a reading. */
export const ROCKFORM_GLSL = `
uniform sampler2D uNoise;
uniform float uDipSeg[96];
vec2 rockForm(float x, float hist, float crest, float seam, float e, int a){
  float h = crest * (1. - uDipSeg[a]*seam) * pow(1.-e, 1.55);
  vec4 n1 = textureLod(uNoise, vec2(x*.25, hist*.25), 3.5);
  vec4 n2 = textureLod(uNoise, vec2(x*.5+.37, hist*.5+.11), 3.);
  // shallow furrows inside a cluster stay smooth: only real valleys get broken rock and gullies
  float deep = smoothstep(.04, .34, uDipSeg[a]);
  float away = max(smoothstep(.25, .95, seam) * (.3 + .7*deep), smoothstep(.04, .4, e));
  float amp = min(1., crest*.42);
  h += ((n1.g-.45)*.36 + (n2.r-.5)*.5 + (n2.g-.4)*.13) * away * amp * (1.-.55*e);
  float g = textureLod(uNoise, vec2(x*.085 + hist*.055 + .17, hist*.14 - x*.02), 2.).r;
  h *= 1. - smoothstep(.43, .68, g) * .3 * max(seam*seam*deep, smoothstep(.05, .5, e));
  h = min(h, crest * (1. - .12*seam) * (1. - .45*e));
  return vec2(x + (n2.r-.5)*.75*e + (n1.b-.5)*.16*e, max(h, -.04));
}`;

export const TERRAIN_VS = `
layout(location=0) in vec4 aCol;   // ridge a, ridge b, blend, flank (-1..1)
layout(location=1) in float aV;    // 0 now .. 1 oldest
uniform mat4 uMVP;
uniform float uDepth, uScroll, uRise, uFlankW;
out vec3 vP; out float vT, vRel, vHist, vSeam, vFlank;
${DATA_GLSL}
${ROCKFORM_GLSL}
void main(){
  float z = -aV*uDepth;
  int a = int(aCol.x), b = int(aCol.y);
  float f = aCol.z, e = abs(aCol.w);
  float s = f*f*(3.-2.*f);
  float t = mix(tempAt(a,z), tempAt(b,z), s);
  float x = mix(uLaneX[a], uLaneX[b], f) + sign(aCol.w)*e*uFlankW;
  float crest = altOf(t)*uRise;
  float seam = pow(max(0., sin(3.14159*f)), .62);
  float hist = z + uScroll;
  // crests stay exact (they are the reading), rock roughness grows away from them
  vec2 r = rockForm(x, hist, crest, seam, e, a);
  float h = r.y;
  vP = vec3(r.x, h, z); vT = t; vRel = crest > .02 ? h/crest : 0.; vHist = hist; vSeam = f < .5 ? f : 1.-f; vFlank = e;
  gl_Position = uMVP*vec4(vP,1.);
}`;

export const GROUND_VS = `
uniform mat4 uMVP; uniform float uScroll; uniform sampler2D uNoise; uniform vec4 uBox;
out vec3 vP; out float vT, vRel, vHist, vSeam, vFlank;
void main(){
  int q = gl_VertexID; ivec2 c = ivec2(q % 201, q / 201);
  float u = float(c.x)/200., w = float(c.y)/160.;
  float x = mix(uBox.x, uBox.y, u), z = -pow(w, 1.8)*uBox.z;
  float hist = z + uScroll;
  float out_ = smoothstep(uBox.w+1., uBox.w+12., abs(x))*.55;
  vec4 n = textureLod(uNoise, vec2(x*.0625+.5, z*.0625), 0.);
  vec4 m = textureLod(uNoise, vec2(x*.25, hist*.25), 0.);
  float y = -.03 + (textureLod(uNoise, vec2(x*.25, hist*.25), 4.).g-.6)*.05 + min(1.,out_) * pow(n.r, 2.6) * 5.5;
  vP = vec3(x, y, z); vT = 0.; vRel = 0.; vHist = hist; vSeam = 1.; vFlank = 1.;
  gl_Position = uMVP*vec4(vP,1.);
}`;

export const ROCK_FS = `
in vec3 vP; in float vT, vRel, vHist, vSeam, vFlank;
out vec4 o;
uniform sampler2D uNoise, uLight, uSlope;
uniform vec3 uEye, uSun, uSunCol, uSkyCol, uFogCol, uRimCol, uMistCol;
uniform vec4 uLightBox;
uniform float uTime, uMist, uH, uTimeOff, uTimeStep, uGround, uHidden0, uHidden1, uDim, uMoodM;
${HEAT_GLSL}
${SQUASH_GLSL}
vec4 tri(vec3 p, vec3 w, float s, vec2 off){
  return texture(uNoise, p.zy*s+off)*w.x + texture(uNoise, p.xz*s+off)*w.y + texture(uNoise, p.xy*s+off)*w.z;
}
void main(){
  vec3 q = vec3(vP.x, vP.y, vHist);
  vec3 dx = dFdx(vP), dy = dFdy(vP);
  vec3 n = normalize(cross(dx, dy));
  vec3 V = normalize(uEye - vP);
  if(dot(n,V) < 0.) n = -n;
  vec3 ng = n;
  vec3 w = pow(abs(ng), vec3(4.)); w /= (w.x+w.y+w.z);
  vec4 big = tri(q, w, .25, vec2(0.));
  vec4 fine = tri(q, w, .5, vec2(.37,.61));
  // bump from the precomputed slopes, projected on the three axes
  vec3 grad = vec3(0.);
  for(int i=0;i<2;i++){
    float sc = i == 0 ? .25 : .5; vec2 off = i == 0 ? vec2(0.) : vec2(.37,.61); float k = i == 0 ? 1. : .55;
    vec2 a = (texture(uSlope, q.zy*sc+off).rg - .5)*8.*k;
    vec2 b = (texture(uSlope, q.xz*sc+off).rg - .5)*8.*k;
    vec2 c = (texture(uSlope, q.xy*sc+off).rg - .5)*8.*k;
    grad += vec3(0., a.y, a.x)*w.x + vec3(b.x, 0., b.y)*w.y + vec3(c.x, c.y, 0.)*w.z;
  }
  n = normalize(ng - (grad - ng*dot(grad,ng)) * mix(.95, .35, uGround));

  // hot rock: each sensor's temperature, cooler towards its foot
  float Tc = vT - pow(1. - clamp(vRel,0.,1.), .75)*50. * (1.-uGround);
  // a wall across the valley (a sudden change) is coloured by its height: a lava front, not a painted bar
  Tc = mix(Tc, ${T0}. + vP.y/uH*${100 - T0}., smoothstep(.45, .8, abs(ng.z)) * (1.-uGround));
  Tc += (big.a-.5)*13. + (fine.r-.5)*8.;
  float flow = uTime*.022*smoothstep(86.,100.,vT);
  vec4 cr = tri(q + vec3(flow*.3, flow, -flow*.5), w, .25, vec2(.19,.73));
  float wid = mix(.015, .112, smoothstep(58., 103., Tc));
  float aa = fwidth(cr.g)*.7 + .004;
  float crack = 1. - smoothstep(wid*.45, wid+aa, cr.g);
  float wid2 = mix(.0, .09, smoothstep(70., 102., Tc));
  float crack2 = (1. - smoothstep(wid2*.4, wid2 + fwidth(fine.g)+.004, fine.g)) * step(68., Tc) * (1.-smoothstep(.12,.4,fwidth(fine.g)));
  float molten = smoothstep(94., 107., Tc + (big.r-.5)*56. + (fine.r-.5)*22.);
  float breathe = .86 + .2*sin(uTime*1.1 + big.b*19. + big.r*9.);
  vec3 em = incand(Tc+1.) * max(crack, crack2*.26) * breathe
          + incand(Tc-5.) * molten * (.2 + 1.5*cr.r*cr.r*cr.r)
          + incand(Tc-21.) * .2;
  // some cells of the crust have cooled: dark plates floating on the glow
  float plate = smoothstep(.02, .09, cr.g - wid*.55) * smoothstep(.42, .5, cr.b) * smoothstep(64., 80., Tc) * (1.-uGround);
  em *= 1. - plate*mix(.86, .5, smoothstep(98., 110., Tc));
  // the valley floors have crusted over: the glow belongs to the ridges
  float ridge = mix(mix(.16, 1., smoothstep(.3, .85, vRel)), 1., uGround);
  em *= ridge;

  vec3 alb = mix(vec3(.014,.022,.036), vec3(.05,.066,.092), big.b*.7 + fine.b*.3) * (.55 + .95*fine.a);
  // frost on cold, upward faces
  float cold = (1. - smoothstep(40., 56., vT)) * (1.-uGround*.8);
  float frost = cold * smoothstep(.45, .9, n.y) * smoothstep(.60, .76, fine.a*.42 + fine.r*.26 + big.r*.32 + clamp(vRel,0.,1.)*.1);
  alb = mix(alb, vec3(.28,.39,.53), frost*.62);
  if(uGround > .5) alb *= .62;

  float sun = max(dot(n, uSun), 0.);
  float up = n.y*.5+.5;
  float ao = mix(.42, 1., smoothstep(-.02, .9, vP.y + clamp(vRel,0.,1.)*.45));
  if(uGround > .5) ao = .9;
  vec3 col = alb * (uSunCol*sun + uSkyCol*(.25+.75*up*up)) * ao;
  vec3 Hh = normalize(uSun+V);
  col += uSunCol * pow(max(dot(n,Hh),0.), 34.) * (.018 + .05*frost) * ao;
  col += uRimCol * pow(1.-max(dot(n,V),0.), 3.) * (.05 + .1*max(0.,-n.z)) * ao;

  // light spilled by the hot ridges onto rock around them
  vec2 lu = vec2((vP.x-uLightBox.x)/(uLightBox.y-uLightBox.x), (vP.z-uLightBox.z)/(uLightBox.w-uLightBox.z));
  vec3 lc = vec3(0.);
  if(lu.x > 0. && lu.x < 1. && lu.y > 0. && lu.y < 1.) lc = texture(uLight, lu).rgb;
  float face = .35 + .65*max(0., n.y*.6 + abs(n.x)*.7);
  col += lc * (alb*4.2 + .006) * face * (.35 + .65*ridge);
  if(uGround > .5) col += lc * (1.-smoothstep(.0,.07+fwidth(big.g), big.g)) * .42 + lc*lc*.012;

  // time lines that travel with the history: on the plain and the gentle slopes only, in the colour of the day
  float zz = -vP.z - uTimeOff;
  float m = abs(zz - floor(zz/uTimeStep+.5)*uTimeStep);
  float fz = max(fwidth(vP.z), .001);
  float tl = (1.-smoothstep(fz*.3, fz*1.3, m)) * step(vP.z, -.06) * step(-vP.z, ${DEPTH}.) * mix(.22*smoothstep(.6,.85,ng.y), 1., uGround);
  col += mix(vec3(.022,.03,.04), vec3(.028,.011,.005), uMoodM) * tl * (1.-molten);

  col += em;

  // mist lying in the hollows, then aerial perspective
  float mn = texture(uNoise, vec2(vP.x*.047 + uTime*.0065, vHist*.06)).r*.65 + texture(uNoise, vec2(vP.x*.11 - uTime*.01, vP.z*.09 + uTime*.004)).r*.35;
  float mist = exp(-max(vP.y,0.)*2.3) * smoothstep(.36,.68,mn) * uMist * smoothstep(-.4, -5., vP.z);
  float hid = smoothstep(uHidden0-.3, uHidden0+1.2, vP.x) * (1.-smoothstep(uHidden1-1.2, uHidden1+.3, vP.x));
  mist = max(mist, hid * (.6 + .45*smoothstep(.25,.62,mn)) * exp(-max(vP.y,0.)*.6));
  col = mix(col, uMistCol, clamp(mist,0.,.92)*.8);
  float dist = length(uEye - vP);
  float fog = 1. - exp(-max(0., dist - 22.) * .03);
  col = mix(col, uFogCol, fog);
  float a = 1.;
  if(uGround > .5) a = 1. - smoothstep(${DEPTH + 1}., ${DEPTH + 9}., -vP.z + (texture(uNoise, vec2(vP.x*.04, .3)).r-.5)*9.);
  o = vec4(squash(col*uDim)*a, a);
}`;

/* The profile of the cut face, shared by the face itself and the line drawn along it. */
export const PROFILE_GLSL = `
uniform float uRise, uFlankW, uScroll;
${DATA_GLSL}
${ROCKFORM_GLSL}
vec2 profile(vec4 c, out float t){
  int a = int(c.x), b = int(c.y);
  float f = c.z, e = abs(c.w);
  float s = f*f*(3.-2.*f);
  t = mix(tempAt(a,0.), tempAt(b,0.), s);
  float x = mix(uLaneX[a], uLaneX[b], f) + sign(c.w)*e*uFlankW;
  return rockForm(x, uScroll, altOf(t)*uRise, pow(max(0., sin(3.14159*f)), .62), e, a);
}`;
export const CLIFF_VS = `
layout(location=0) in vec4 aCol;
layout(location=1) in float aV;   // 0 bottom, 1 surface
uniform mat4 uMVP; uniform float uBase;
out vec3 vP; out float vTop, vT;
${PROFILE_GLSL}
void main(){
  float t;
  vec2 p = profile(aCol, t);
  float y = aV > .5 ? p.y : -uBase;
  vP = vec3(p.x, y, .002); vTop = p.y; vT = t;
  gl_Position = uMVP*vec4(vP,1.);
}`;
/* The line along the cut: bright where it is a reading (near a ridge), a dim rock edge in the valleys. */
export const EDGE_VS = `
layout(location=0) in vec4 aPrev;
layout(location=1) in vec4 aCol;
layout(location=2) in vec4 aNext;
layout(location=3) in float aSide;
uniform mat4 uMVP; uniform vec2 uView; uniform float uDpr, uCrestA[96];
out vec3 vC; out float vD, vW, vA;
${PROFILE_GLSL}
${HEAT_GLSL}
void main(){
  float t, t0, t1;
  vec2 p = profile(aCol, t), p0 = profile(aPrev, t0), p1 = profile(aNext, t1);
  float e = abs(aCol.w);
  float near = e > 0. ? 1. - smoothstep(0., .16, e) : 1. - smoothstep(.1, .52, sin(3.14159*aCol.z));
  near *= mix(.35, 1., uCrestA[int(aCol.z < .5 ? aCol.x : aCol.y)]);
  vec4 c = uMVP*vec4(p, .004, 1.), c0 = uMVP*vec4(p0, .004, 1.), c1 = uMVP*vec4(p1, .004, 1.);
  vec2 d = c1.xy/c1.w*uView - c0.xy/c0.w*uView;
  d = length(d) > 1e-4 ? normalize(d) : vec2(1., 0.);
  float hw = mix(.55, 1., near)*uDpr;
  vD = aSide*(hw+1.); vW = hw; vA = 1.;
  c.xy += vec2(-d.y, d.x) * vD * 2./uView * c.w;
  float warm = smoothstep(54., 72., t);
  vec3 hot = mix(vec3(.42,.62,.82), incand(t+8.)*1.25 + vec3(.1,.03,.01), warm);
  vec3 dim = mix(vec3(.085,.12,.165), incand(min(t, 82.))*.2 + vec3(.075,.02,.01), warm); // a rock edge, not a reading
  vC = t < 26.5 ? vec3(.07,.11,.16) : mix(dim, hot, near);
  gl_Position = c;
}`;
/* One fine line along the top of every ridge: real geometry, about 1.7 px wide. */
export const CREST_VS = `
uniform mat4 uMVP; uniform vec3 uEye, uFogCol; uniform vec2 uView; uniform float uDpr, uDepth, uCrestA[96], uRiseL[96];
uniform int uMain;
out vec3 vC; out float vD, vW, vA;
${DATA_GLSL}
${HEAT_GLSL}
void main(){
  int l = gl_InstanceID, k = gl_VertexID >> 1;
  float side = (gl_VertexID & 1) == 1 ? 1. : -1.;
  float dz = uDepth/259.;
  float z = -float(k)*dz;
  float t = tempAt(l, z), rise = uRiseL[l], x = uLaneX[l];
  float h = altOf(t)*rise, h0 = altOf(tempAt(l, min(0., z+dz)))*rise, h1 = altOf(tempAt(l, max(-uDepth, z-dz)))*rise;
  vec3 P = vec3(x, h, z);
  float dist = length(uEye - P);
  // nudged towards the eye along its own ray: same place on screen, never half buried
  vec4 c = uMVP*vec4(P + normalize(uEye - P)*.11, 1.);
  vec4 c0 = uMVP*vec4(x, h0, z+dz, 1.), c1 = uMVP*vec4(x, h1, z-dz, 1.);
  vec2 d = c1.xy/c1.w*uView - c0.xy/c0.w*uView;
  d = length(d) > 1e-4 ? normalize(d) : vec2(0., 1.);
  float hw = (l == uMain ? 1.5 : .85)*uDpr;
  vD = side*(hw+1.); vW = hw;
  c.xy += vec2(-d.y, d.x) * vD * 2./uView * c.w;
  vec3 col = mix(vec3(.22,.34,.47), incand(t+7.)*1.15 + vec3(.05,.02,.01), smoothstep(55., 72., t));
  vC = mix(col, uFogCol, 1. - exp(-max(0., dist - 22.) * .03));
  // where the land climbs or drops suddenly, the line steps aside
  float wall = smoothstep(2.5, 6., abs(h1 - h0)/(2.*dz));
  vA = uCrestA[l] * (1. - wall) * step(26.5, t) * step(.02, rise);
  gl_Position = vA > .004 ? c : vec4(0., 0., 2., 1.);
}`;
export const LINE_FS = `
in vec3 vC; in float vD, vW, vA; out vec4 o;
${SQUASH_GLSL}
void main(){
  float a = clamp(vW + .5 - abs(vD), 0., 1.) * vA;
  o = vec4(squash(vC)*a, a);
}`;
/* The scale belongs to the slice: 40, 60, 80, 100 degrees across the front plane. */
export const RULE_VS = `
uniform mat4 uMVP; uniform vec2 uView, uX; uniform float uH, uDpr;
void main(){
  float t = 40. + 20.*float(gl_InstanceID);
  float y = max(0., t - ${T0}.) / ${100 - T0}. * uH;
  vec4 c = uMVP*vec4((gl_VertexID & 1) == 1 ? uX.y : uX.x, y, .001, 1.);
  c.y += ((gl_VertexID >> 1) == 1 ? 1. : -1.) * .5*uDpr * 2./uView.y * c.w;
  gl_Position = c;
}`;
export const RULE_FS = `
out vec4 o;
void main(){ o = vec4(vec3(.04), .12); }`;
/* Without administrator rights: a bank of its own over the hidden part, whatever the weather. */
export const BANK_VS = `
uniform mat4 uMVP; uniform vec2 uX; uniform float uH;
out vec3 vP; flat out float vSeed, vFoot;
void main(){
  float n = float(gl_InstanceID);
  float z = -13.6 + n*n*.08 + n*1.66;
  if(gl_InstanceID == 7) z = .02;
  // sheets standing on the plain fade into it; only the one on the cut face hangs below
  vFoot = gl_InstanceID == 7 ? -1.3 : -.05;
  vec2 c = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  vP = vec3(mix(uX.x, uX.y, c.x), mix(-1.3, 4.4*uH, c.y), z); vSeed = n*.173;
  gl_Position = uMVP*vec4(vP,1.);
}`;
export const BANK_FS = `
in vec3 vP; flat in float vSeed, vFoot; out vec4 o;
uniform sampler2D uNoise; uniform vec2 uX; uniform float uTime, uH; uniform vec3 uCol;
${SQUASH_GLSL}
void main(){
  float n = texture(uNoise, vec2(vP.x*.075 + uTime*.0055 + vSeed*3.1, vP.y*.1 + vSeed)).r;
  float n2 = texture(uNoise, vec2(vP.x*.19 - uTime*.009 + vSeed*7.3, vP.y*.25 + uTime*.0025)).r;
  float top = (1.3 + (n-.5)*2.6 + (n2-.5)*1.3) * uH;
  float ex = smoothstep(0., 1.1, vP.x - uX.x + (n2-.5)*1.6) * smoothstep(0., 1.1, uX.y - vP.x + (n-.5)*1.6);
  // nothing may reach the border of its sheet
  ex *= smoothstep(0., .7, vP.x - uX.x) * smoothstep(0., .7, uX.y - vP.x);
  float a = smoothstep(top+.5, top-.7, vP.y) * ex * smoothstep(vFoot, vFoot + 1.2*uH, vP.y) * smoothstep(4.4*uH, 3.2*uH, vP.y) * mix(.34, .62, smoothstep(.3,.7,n2));
  vec3 col = uCol * mix(.62, 1.3, smoothstep(0., max(.4, top), vP.y)) * (.55 + .9*n2);
  o = vec4(squash(col)*a, a);
}`;
export const SLAB_VS = `
uniform mat4 uMVP; uniform vec4 uBox; uniform float uBase;
out vec3 vP; out float vTop, vT;
void main(){
  vec2 c = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  vP = vec3(mix(uBox.x, uBox.y, c.x), mix(-uBase, -.02, c.y), 0.); vTop = -.02; vT = 0.;
  gl_Position = uMVP*vec4(vP,1.);
}`;
/* The cut face: basalt columns, and the heat showing from inside. */
export const CLIFF_FS = `
in vec3 vP; in float vTop, vT;
out vec4 o;
uniform sampler2D uNoise, uLight; uniform vec3 uSkyCol, uRimCol; uniform vec4 uLightBox; uniform float uTime, uDim, uH;
${HEAT_GLSL}
${SQUASH_GLSL}
float h1(float n){ return fract(sin(n*91.345)*47453.5453); }
void main(){
  vec4 nz = texture(uNoise, vP.xy*.25);
  vec4 nf = texture(uNoise, vP.xy*.9 + .3);
  // tall basalt prisms of uneven width, each with three faces; only a few of them are broken across
  float cx = vP.x/.3 + (texture(uNoise, vec2(vP.x*.13, vP.y*.025)).r-.5)*3.4;
  float id = floor(cx), fx = fract(cx);
  float yy = vP.y/(.8 + h1(id)*1.3) + h1(id+7.)*9. + (fx-.5)*(h1(id+3.)-.5)*.3 + (nf.r-.5)*.05;
  float row = floor(yy), fy = fract(yy);
  float aax = fwidth(cx)*1.2, aay = fwidth(yy)*1.2;
  float open_ = smoothstep(58., 96., vT - max(0., vTop - vP.y)*26.);
  float jv = 1. - smoothstep(.015+.04*open_, .05+.07*open_+aax, min(fx, 1.-fx));
  float jh = (1. - smoothstep(.008+.012*open_, .022+.03*open_+aay, min(fy, 1.-fy))) * step(.3, h1(id*3.1 + row));
  float joint = max(jv, jh*.75);
  float cell = h1(id*13.7 + row);
  float bl = .2 + h1(id+11.)*.2, br_ = .74 + h1(id+5.)*.16;
  float facet = mix(mix(1.55, .9, smoothstep(bl-aax, bl+aax, fx)), .4, smoothstep(br_-aax, br_+aax, fx)) * (.75 + .5*cell);
  vec3 alb = mix(vec3(.011,.014,.019), vec3(.028,.033,.042), h1(id*5.3)) * (.6+.8*nf.a);
  vec3 col = alb * mix(uSkyCol, vec3(dot(uSkyCol, vec3(.33))), .6) * facet * 1.35;
  col *= 1. - joint*.75;
  float depth = max(0., vTop - vP.y);
  float Tin = vT - 4. - depth*26. + (nz.r-.5)*22.;
  vec3 em = incand(Tin) * (joint*1.5 + .07*(.4+nf.r)) + incand(vT - depth*75. - 6.) * .24;
  float br = .9 + .12*sin(uTime*.9 + cell*20.);
  col += em*br*(vTop > 0. ? 1. : 0.);
  vec2 lu = vec2((vP.x-uLightBox.x)/(uLightBox.y-uLightBox.x), (0.-uLightBox.z)/(uLightBox.w-uLightBox.z));
  if(vT < 1. && lu.x > 0. && lu.x < 1.){ vec3 lc = texture(uLight, lu).rgb; col += lc * exp(-depth*2.6) * (joint*.4 + .025); }
  col *= .28 + .72*smoothstep(-2.3, .1, vP.y);
  // the scale of the section, etched in the rock
  float tAlt = ${T0}. + vP.y/uH*${100 - T0}.;
  float fw = max(fwidth(tAlt), .001);
  float iso = (1. - smoothstep(fw*.45, fw*1.2, abs(tAlt - floor(tAlt/20.+.5)*20.))) * step(30., tAlt) * step(26.5, vT);
  col = mix(col, vec3(.34,.33,.34), iso*.28);
  o = vec4(squash(col*uDim), 1.);
}`;

export const SKY_FS = `
in vec2 vUv; out vec4 o;
uniform sampler2D uNoise;
uniform float uMood, uTime, uHor, uAspect, uYaw, uDim;
${SQUASH_GLSL}
vec3 lin(vec3 c){ return pow(c, vec3(2.2)); }
float n1(float x, float s){ return texture(uNoise, vec2(x, s)).r; }
void main(){
  float y = vUv.y - uHor;              // 0 at the horizon
  float x = vUv.x*uAspect + uYaw*1.1;
  float m = smoothstep(.08, .95, uMood);
  float h = clamp(y/max(.12, 1.-uHor), 0., 1.);
  vec3 cold = mix(lin(vec3(.80,.66,.64)), lin(vec3(.34,.45,.60)), smoothstep(0.,.42,h));
  cold = mix(cold, lin(vec3(.055,.10,.18)), smoothstep(.3,1.,h));
  vec3 hot = mix(lin(vec3(.80,.30,.085)), lin(vec3(.24,.062,.04)), smoothstep(0.,.3,h));
  hot = mix(hot, lin(vec3(.052,.028,.028)), smoothstep(.3,.95,h));
  vec3 col = mix(cold, hot, m);

  vec2 sunP = vec2(uAspect*.73 - uYaw*.5, .09);
  vec2 d = vec2(x - uYaw*1.1 - sunP.x, y - sunP.y);
  float r = length(d);
  col += mix(lin(vec3(1.,.82,.68))*.5, lin(vec3(1.,.3,.08))*.22, m) * exp(-r*7.) ;
  col = mix(col, mix(vec3(1.35,1.02,.82), vec3(1.0,.16,.035), m), (1.-smoothstep(.030,.033,r))*(.95-.45*m));

  // stratus at dawn, billowing ash when hot
  float tm = uTime*(.0016 + .006*m);
  float c1 = texture(uNoise, vec2(x*.16 + tm, y*1.25)).r*.68 + texture(uNoise, vec2(x*.55 + tm*2.2, y*3.2)).a*.32;
  float strat = smoothstep(.50,.72,c1) * smoothstep(.0,.08,y);
  col = mix(col, mix(lin(vec3(.93,.76,.73)), lin(vec3(.30,.33,.46)), smoothstep(.02,.24,y)), strat*.62*(1.-m));
  vec2 bp = vec2(x*.34 - tm, y*.8 - tm*.6);
  vec2 warp = texture(uNoise, bp*.7).ra - .5;
  float c2 = texture(uNoise, bp + warp*.28).r*.7 + texture(uNoise, bp*2.7 - warp*.2).a*.3;
  float ash = smoothstep(.36,.62,c2) * smoothstep(.02,.13,y) * m;
  vec3 ashCol = mix(lin(vec3(.56,.19,.07)), lin(vec3(.07,.045,.05)), smoothstep(.02,.22,y + (c2-.52)*.8));
  ashCol += lin(vec3(.95,.34,.08)) * smoothstep(.62,.4,c2) * smoothstep(.2,.02,y) * .35;
  col = mix(col, ashCol, ash*.9);

  // a distant volcano, awake only when it is hot here
  float vx = x - uAspect*.36 - uYaw*.2;
  float cone = .118 - abs(vx)*.46 - .02*n1(x*.9, .33);
  cone = min(cone, .092 + .012*n1(x*3.1, .7));
  float erupt = smoothstep(.55,.95,uMood) * .6;
  float aa = 1.6/900.;
  vec3 hazeCol = mix(lin(vec3(.62,.58,.62)), lin(vec3(.55,.18,.06)), m);
  vec3 farCol = mix(lin(vec3(.29,.36,.49)), lin(vec3(.17,.052,.042)), m);
  // far off, half lost in the air: scenery, not a reading
  col = mix(col, mix(farCol, hazeCol, .3), smoothstep(cone+aa*2., cone-aa*2., y) * .6);
  if(erupt > 0.){
    float py = y - .09;
    float wob = (texture(uNoise, vec2(vx*1.3, py*1.6 - uTime*.035)).r - .5);
    float wd = .016 + max(py,0.)*.42;
    float plume = smoothstep(wd, wd*.2, abs(vx - py*py*.9 + wob*.13)) * step(0.,py) * (1.-smoothstep(.2,.34,py));
    float puff = smoothstep(.28,.66, texture(uNoise, vec2(vx*2.6, py*2.4 - uTime*.06)).r + .12);
    wob *= .8;
    vec3 pc = mix(lin(vec3(1.,.44,.1))*1.5, lin(vec3(.13,.075,.07)), smoothstep(.0,.085,py + wob*.08));
    col = mix(col, pc, plume*puff*erupt);
    col += vec3(1.,.22,.02) * exp(-length(vec2(vx*1.3, py))*19.) * erupt * .8;
  }
  float far = .052 + (n1(x*.23, .11)-.5)*.17 + (n1(x*.9, .52)-.5)*.045;
  float near = .014 + (n1(x*.37 + .4, .81)-.5)*.13 + (n1(x*1.5, .27)-.5)*.03;
  vec3 nearCol = mix(lin(vec3(.165,.23,.34)), lin(vec3(.090,.033,.030)), m);
  col = mix(col, mix(farCol, hazeCol, smoothstep(.055,-.02,y)), smoothstep(far+aa, far-aa, y));
  col = mix(col, mix(nearCol, hazeCol, smoothstep(.028,-.035,y)*.8), smoothstep(near+aa, near-aa, y));
  o = vec4(squash(col*uDim), 1.);
}`;

export const PART_VS = `
layout(location=0) in vec3 aPos; layout(location=1) in vec3 aInfo; // age 0..1, size, seed
uniform mat4 uMVP; uniform float uPx;
out vec3 vI;
void main(){ gl_Position = uMVP*vec4(aPos,1.); vI = aInfo; gl_PointSize = clamp(aInfo.y*uPx/gl_Position.w, 1.5, 420.); }`;
export const EMBER_FS = `
in vec3 vI; out vec4 o;
${HEAT_GLSL}
${SQUASH_GLSL}
void main(){
  float r = length(gl_PointCoord-.5)*2.; if(r>1.) discard;
  float k = (1.-r*r) * smoothstep(0.,.08,vI.x) * (1.-smoothstep(.55,1.,vI.x));
  o = vec4(squash(incand(mix(106., 76., vI.x) + vI.z*6.) * k * 1.4), 0.);
}`;
export const SMOKE_FS = `
in vec3 vI; out vec4 o;
uniform sampler2D uNoise;
${SQUASH_GLSL}
void main(){
  vec2 c = gl_PointCoord-.5;
  vec2 sd = vec2(vI.z*7.3, vI.z*3.1 + vI.x*.12);
  float n = texture(uNoise, c*.85 + sd).r, n2 = texture(uNoise, c*2.1 - sd).a;
  float r = length(c)*2.1 + (n-.5)*3.4 + (n2-.5)*1.1;
  float a = smoothstep(1.1, -.1, r) * smoothstep(0.,.22,vI.x) * (1.-smoothstep(.35,1.,vI.x)) * .42 * smoothstep(.5,.22,length(c));
  vec3 col = mix(vec3(.17,.036,.008), vec3(.012,.009,.011), smoothstep(.0,.3,vI.x + (c.y*-.5)));
  o = vec4(squash(col)*a, a);
}`;

export const BRIGHT_FS = `
in vec2 vUv; out vec4 o; uniform sampler2D uTex; uniform vec2 uPx; uniform float uThr;
${SQUASH_GLSL}
void main(){
  vec3 c = vec3(0.);
  for(int i=0;i<4;i++) c += unsquash(texture(uTex, vUv + uPx*vec2(i&1, i>>1) - uPx*.5).rgb);
  c *= .25;
  float l = max(c.r, max(c.g, c.b));
  o = vec4(c * smoothstep(uThr, uThr+.7, l), 1.);
}`;
export const DOWN_FS = `
in vec2 vUv; out vec4 o; uniform sampler2D uTex; uniform vec2 uPx;
void main(){
  vec3 c = texture(uTex, vUv).rgb*4.;
  c += texture(uTex, vUv+uPx).rgb + texture(uTex, vUv-uPx).rgb + texture(uTex, vUv+vec2(uPx.x,-uPx.y)).rgb + texture(uTex, vUv+vec2(-uPx.x,uPx.y)).rgb;
  o = vec4(c/8., 1.);
}`;
export const FINAL_FS = `
in vec2 vUv; out vec4 o;
uniform sampler2D uScene, uB1, uB2, uB3, uB4, uNoise;
uniform float uTime, uHaze, uAspect, uMood;
${SQUASH_GLSL}
// tent filter: a bilinear enlargement alone shows the glow of a lone spark as a square
vec3 soft(sampler2D s, vec2 p){
  vec2 d = 1./vec2(textureSize(s, 0));
  vec3 c = texture(s, p).rgb*4.;
  c += (texture(s, p+vec2(d.x,0.)).rgb + texture(s, p-vec2(d.x,0.)).rgb + texture(s, p+vec2(0.,d.y)).rgb + texture(s, p-vec2(0.,d.y)).rgb)*2.;
  c += texture(s, p+d).rgb + texture(s, p-d).rgb + texture(s, p+vec2(d.x,-d.y)).rgb + texture(s, p+vec2(-d.x,d.y)).rgb;
  return c/16.;
}
void main(){
  vec2 uv = vUv;
  vec3 under = texture(uB3, uv - vec2(0., .045)).rgb;
  float heat = clamp(dot(under, vec3(.5,.35,.15))*1.4, 0., 1.) * uHaze;
  vec2 wob = vec2(texture(uNoise, vec2(uv.x*uAspect*2.1, uv.y*2.6 - uTime*.19)).a, texture(uNoise, vec2(uv.x*uAspect*2.1+.5, uv.y*2.6 - uTime*.23)).a) - .48;
  uv += wob * heat * .011;
  vec3 c = unsquash(texture(uScene, uv).rgb);
  c += texture(uB1, uv).rgb*.13 + soft(uB2, uv)*.17 + soft(uB3, uv)*.22 + soft(uB4, uv)*.28;
  c = (c*(2.51*c+.03)) / (c*(2.43*c+.59)+.14);
  c = pow(clamp(c,0.,1.), vec3(1./2.2));
  vec2 q = vUv - .5;
  c *= 1. - dot(q,q)*(.32 + .25*uMood);
  c += (fract(sin(dot(gl_FragCoord.xy, vec2(12.9898,78.233)))*43758.5453)-.5)/160.;
  o = vec4(c, 1.);
}`;
