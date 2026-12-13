// Moving satellites from compact circular elements: the Mac's /api/constellation (backend/fleet.py
// circular()), or the demo's copy of it. Good to a degree or two for a day: plenty for the Earth view.
// The dome itself uses the Mac's full SGP4 positions.
export const D2R = Math.PI / 180, R2D = 180 / Math.PI, RE = 6378.137;

export function gmst(t) {                    // same formula as sgp4's gstime (IAU-82)
  const tut1 = (t / 86400 + 2440587.5 - 2451545.0) / 36525.0;
  let g = -6.2e-6 * tut1 ** 3 + 0.093104 * tut1 ** 2 + (876600.0 * 3600 + 8640184.812866) * tut1 + 67310.54841;
  g = ((g * D2R) / 240.0) % (2 * Math.PI);
  return g < 0 ? g + 2 * Math.PI : g;
}

export function sunECI(t) {                  // unit vector to the Sun (Astronomical Almanac, ~0.01°)
  const n = t / 86400 + 2440587.5 - 2451545.0;
  const L = (280.460 + 0.9856474 * n) * D2R, g = (357.528 + 0.9856003 * n) * D2R;
  const lam = L + 1.915 * D2R * Math.sin(g) + 0.020 * D2R * Math.sin(2 * g), eps = (23.439 - 0.0000004 * n) * D2R;
  return [Math.cos(lam), Math.cos(eps) * Math.sin(lam), Math.sin(eps) * Math.sin(lam)];
}

// Earth-fixed (km) -> the globe scene: Earth radii, y toward the North Pole, x toward 0° longitude.
export function toScene(x, y, z, out) { out.x = x / RE; out.y = z / RE; out.z = -y / RE; return out; }

export function latLonOf(x, y, z) {          // the point on Earth below (geodetic, ~0.1°)
  return { lat: Math.atan2(z, Math.hypot(x, y) * (1 - 0.00669438)) * R2D, lon: Math.atan2(y, x) * R2D };
}

export class Fleet {
  constructor(E) {
    const n = E.ids.length;
    this.E = E; this.n = n; this.t0 = E.t0;
    this.ci = new Float64Array(n); this.si = new Float64Array(n); this.om0 = new Float64Array(n); this.omd = new Float64Array(n);
    this.u0 = new Float64Array(n); this.ud = new Float64Array(n); this.r = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      this.ci[i] = Math.cos(E.inc[i] * D2R); this.si[i] = Math.sin(E.inc[i] * D2R);
      this.om0[i] = E.raan[i] * D2R; this.omd[i] = E.odot[i] * D2R / 86400;
      this.u0[i] = E.u[i] * D2R; this.ud[i] = E.udot[i] * D2R; this.r[i] = E.r[i];
    }
  }
  // Earth-fixed km of satellite i at unix time t
  ecef(i, t, out = [0, 0, 0]) {
    const dt = t - this.t0, g = gmst(t), om = this.om0[i] + this.omd[i] * dt, u = this.u0[i] + this.ud[i] * dt;
    return this._ecef(i, om, u, Math.cos(g), Math.sin(g), out);
  }
  _ecef(i, om, u, cg, sg, out) {
    const cu = Math.cos(u), su = Math.sin(u), co = Math.cos(om), so = Math.sin(om), r = this.r[i];
    const xi = r * (co * cu - so * su * this.ci[i]), yi = r * (so * cu + co * su * this.ci[i]), z = r * su * this.si[i];
    out[0] = cg * xi + sg * yi; out[1] = -sg * xi + cg * yi; out[2] = z;
    return out;
  }
  // every satellite in globe-scene coordinates (Earth radii) into a Float32Array of 3n
  positions(t, out) {
    const dt = t - this.t0, g = gmst(t), cg = Math.cos(g), sg = Math.sin(g), p = [0, 0, 0];
    for (let i = 0; i < this.n; i++) {
      this._ecef(i, this.om0[i] + this.omd[i] * dt, this.u0[i] + this.ud[i] * dt, cg, sg, p);
      out[3 * i] = p[0] / RE; out[3 * i + 1] = p[2] / RE; out[3 * i + 2] = -p[1] / RE;
    }
    return out;
  }
  raanAt(i, t) { return ((this.om0[i] + this.omd[i] * (t - this.t0)) * R2D % 360 + 360) % 360; }
  // the satellite's whole orbit ring at time t (globe scene), as n+1 points
  ring(i, t, n = 128) {
    const g = gmst(t), cg = Math.cos(g), sg = Math.sin(g), om = this.om0[i] + this.omd[i] * (t - this.t0), pts = [], p = [0, 0, 0];
    for (let k = 0; k <= n; k++) { this._ecef(i, om, (k / n) * 2 * Math.PI, cg, sg, p); pts.push([p[0] / RE, p[2] / RE, -p[1] / RE]); }
    return pts;
  }
}
