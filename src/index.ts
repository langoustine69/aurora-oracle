import { createAgent } from '@lucid-agents/core';
import { http } from '@lucid-agents/http';
import { createAgentApp } from '@lucid-agents/hono';
import { payments, paymentsFromEnv } from '@lucid-agents/payments';
import { z } from 'zod';

const agent = await createAgent({
  name: 'aurora-oracle',
  version: '1.0.0',
  description: 'Real-time aurora forecast and space weather data from NOAA SWPC. Track geomagnetic storms, solar wind, Kp index, and aurora visibility for any location.',
})
  .use(http())
  .use(payments({ config: paymentsFromEnv() }))
  .build();

const { app, addEntrypoint } = await createAgentApp(agent);

// === HELPER: Fetch JSON from NOAA SWPC ===
async function fetchJSON(url: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`NOAA API error: ${response.status}`);
  return response.json();
}

// === HELPER: Parse NOAA array format to objects ===
function parseNoaaTable(data: any[][]): any[] {
  if (!data || data.length < 2) return [];
  const headers = data[0];
  return data.slice(1).map(row => {
    const obj: any = {};
    headers.forEach((h, i) => obj[h] = row[i]);
    return obj;
  });
}

// === HELPER: Get aurora probability for coordinates ===
function getAuroraProbability(ovationData: any, lat: number, lon: number): number {
  const coords = ovationData.coordinates;
  if (!coords) return 0;
  
  // Normalize longitude to 0-359
  let normLon = Math.round(((lon % 360) + 360) % 360);
  let normLat = Math.round(lat);
  
  // Find closest match
  for (const [cLon, cLat, prob] of coords) {
    if (cLon === normLon && cLat === normLat) {
      return prob;
    }
  }
  
  // Find nearest
  let closest = coords[0];
  let minDist = Infinity;
  for (const [cLon, cLat, prob] of coords) {
    const dist = Math.abs(cLon - normLon) + Math.abs(cLat - normLat);
    if (dist < minDist) {
      minDist = dist;
      closest = [cLon, cLat, prob];
    }
  }
  return closest[2];
}

// === FREE ENDPOINT: Space weather overview ===
addEntrypoint({
  key: 'overview',
  description: 'Free overview of current space weather conditions - try before you buy',
  input: z.object({}),
  price: { amount: 0 },
  handler: async () => {
    const [kpData, plasmaRaw] = await Promise.all([
      fetchJSON('https://services.swpc.noaa.gov/json/planetary_k_index_1m.json'),
      fetchJSON('https://services.swpc.noaa.gov/products/solar-wind/plasma-5-minute.json'),
    ]);
    
    const latestKp = kpData[kpData.length - 1];
    const plasma = parseNoaaTable(plasmaRaw);
    const latestPlasma = plasma[plasma.length - 1];
    
    const kpValue = latestKp?.kp_index || latestKp?.estimated_kp || 0;
    
    return {
      output: {
        summary: {
          currentKp: kpValue,
          kpDescription: kpValue >= 5 ? 'STORM' : kpValue >= 4 ? 'Active' : kpValue >= 3 ? 'Unsettled' : 'Quiet',
          auroraVisibility: kpValue >= 5 ? 'Visible at mid-latitudes (40°+)' : kpValue >= 4 ? 'Visible at high latitudes (50°+)' : 'Visible at polar latitudes (65°+)',
          solarWindSpeed: latestPlasma?.speed ? `${latestPlasma.speed} km/s` : 'N/A',
        },
        fetchedAt: new Date().toISOString(),
        dataSource: 'NOAA Space Weather Prediction Center (live)',
        endpoints: {
          free: ['overview'],
          paid: ['kp-forecast', 'aurora-location', 'solar-wind', 'alerts', 'full-report']
        }
      }
    };
  },
});

// === PAID ENDPOINT 1: Kp Index Forecast ($0.001) ===
addEntrypoint({
  key: 'kp-forecast',
  description: '3-day Kp index forecast with observed and predicted values',
  input: z.object({
    days: z.number().min(1).max(3).optional().default(3)
  }),
  price: { amount: 1000 },
  handler: async (ctx) => {
    const data = await fetchJSON('https://services.swpc.noaa.gov/products/noaa-planetary-k-index-forecast.json');
    const parsed = parseNoaaTable(data);
    
    // Filter to requested days
    const now = new Date();
    const cutoff = new Date(now.getTime() + ctx.input.days * 24 * 60 * 60 * 1000);
    
    const forecast = parsed.filter(row => {
      const rowTime = new Date(row.time_tag);
      return rowTime <= cutoff;
    }).map(row => ({
      time: row.time_tag,
      kp: parseFloat(row.kp),
      type: row.observed,
      noaaScale: row.noaa_scale,
      auroraLatitude: parseFloat(row.kp) >= 5 ? '~50°' : parseFloat(row.kp) >= 4 ? '~55°' : parseFloat(row.kp) >= 3 ? '~60°' : '~65°'
    }));
    
    const maxKp = Math.max(...forecast.map(f => f.kp));
    
    return {
      output: {
        forecast,
        summary: {
          maxKp,
          stormExpected: maxKp >= 5,
          bestViewingWindow: forecast.filter(f => f.kp >= 4).map(f => f.time)
        },
        daysRequested: ctx.input.days,
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID ENDPOINT 2: Aurora at Location ($0.002) ===
addEntrypoint({
  key: 'aurora-location',
  description: 'Aurora visibility probability for a specific latitude/longitude',
  input: z.object({
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180)
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const [ovationData, kpData] = await Promise.all([
      fetchJSON('https://services.swpc.noaa.gov/json/ovation_aurora_latest.json'),
      fetchJSON('https://services.swpc.noaa.gov/json/planetary_k_index_1m.json')
    ]);
    
    const probability = getAuroraProbability(ovationData, ctx.input.latitude, ctx.input.longitude);
    const latestKp = kpData[kpData.length - 1];
    const kpValue = latestKp?.kp_index || 0;
    
    return {
      output: {
        location: {
          latitude: ctx.input.latitude,
          longitude: ctx.input.longitude
        },
        aurora: {
          probability,
          probabilityPercent: `${probability}%`,
          visibility: probability >= 50 ? 'Excellent' : probability >= 30 ? 'Good' : probability >= 15 ? 'Possible' : probability >= 5 ? 'Low' : 'Very Low',
          recommendation: probability >= 30 ? 'Go outside and look north!' : probability >= 15 ? 'Worth checking if skies are clear' : 'Unlikely to see aurora at this location'
        },
        conditions: {
          currentKp: kpValue,
          observationTime: ovationData['Observation Time'],
          forecastTime: ovationData['Forecast Time']
        },
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID ENDPOINT 3: Solar Wind ($0.002) ===
addEntrypoint({
  key: 'solar-wind',
  description: 'Real-time solar wind plasma and magnetic field data',
  input: z.object({
    minutes: z.number().min(5).max(60).optional().default(15)
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const [plasmaRaw, magRaw] = await Promise.all([
      fetchJSON('https://services.swpc.noaa.gov/products/solar-wind/plasma-5-minute.json'),
      fetchJSON('https://services.swpc.noaa.gov/products/solar-wind/mag-5-minute.json')
    ]);
    
    const plasma = parseNoaaTable(plasmaRaw);
    const mag = parseNoaaTable(magRaw);
    
    // Get last N minutes of data
    const limit = Math.ceil(ctx.input.minutes / 5);
    const recentPlasma = plasma.slice(-limit);
    const recentMag = mag.slice(-limit);
    
    const latestPlasma = recentPlasma[recentPlasma.length - 1];
    const latestMag = recentMag[recentMag.length - 1];
    
    return {
      output: {
        current: {
          plasma: {
            density: latestPlasma?.density ? `${latestPlasma.density} p/cm³` : null,
            speed: latestPlasma?.speed ? `${latestPlasma.speed} km/s` : null,
            temperature: latestPlasma?.temperature ? `${parseInt(latestPlasma.temperature).toLocaleString()} K` : null,
            time: latestPlasma?.time_tag
          },
          magneticField: {
            bz: latestMag?.bz_gsm ? `${parseFloat(latestMag.bz_gsm).toFixed(2)} nT` : null,
            bt: latestMag?.bt ? `${parseFloat(latestMag.bt).toFixed(2)} nT` : null,
            bzDirection: latestMag?.bz_gsm ? (parseFloat(latestMag.bz_gsm) < 0 ? 'Southward (favorable for aurora)' : 'Northward') : null,
            time: latestMag?.time_tag
          }
        },
        interpretation: {
          speedCategory: latestPlasma?.speed ? (parseFloat(latestPlasma.speed) > 600 ? 'Fast' : parseFloat(latestPlasma.speed) > 400 ? 'Moderate' : 'Slow') : 'Unknown',
          geomagneticImpact: latestMag?.bz_gsm && parseFloat(latestMag.bz_gsm) < -5 ? 'High aurora potential' : latestMag?.bz_gsm && parseFloat(latestMag.bz_gsm) < 0 ? 'Moderate aurora potential' : 'Low aurora potential'
        },
        history: {
          plasma: recentPlasma,
          mag: recentMag
        },
        minutesRequested: ctx.input.minutes,
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID ENDPOINT 4: Active Alerts ($0.003) ===
addEntrypoint({
  key: 'alerts',
  description: 'Active space weather alerts and warnings from NOAA',
  input: z.object({
    type: z.enum(['all', 'geomagnetic', 'solar', 'radiation']).optional().default('all')
  }),
  price: { amount: 3000 },
  handler: async (ctx) => {
    const alerts = await fetchJSON('https://services.swpc.noaa.gov/products/alerts.json');
    
    // Filter by type if requested
    let filtered = alerts;
    if (ctx.input.type !== 'all') {
      const typePatterns: Record<string, string[]> = {
        geomagnetic: ['K-index', 'Geomagnetic', 'WARK', 'ALTK'],
        solar: ['X-ray', 'Flare', 'Solar', 'ALTTP', 'SUMX'],
        radiation: ['Proton', 'Electron', 'Radiation', 'ALTPX', 'ALTEF']
      };
      const patterns = typePatterns[ctx.input.type] || [];
      filtered = alerts.filter((a: any) => 
        patterns.some(p => a.message?.includes(p) || a.product_id?.includes(p))
      );
    }
    
    const parsed = filtered.map((alert: any) => ({
      id: alert.product_id,
      issuedAt: alert.issue_datetime,
      summary: alert.message?.split('\n').filter((l: string) => l.trim()).slice(0, 5).join(' | '),
      fullMessage: alert.message
    }));
    
    return {
      output: {
        activeAlerts: parsed.slice(0, 10),
        totalCount: filtered.length,
        filterApplied: ctx.input.type,
        severity: filtered.some((a: any) => a.product_id?.includes('5') || a.message?.includes('G3') || a.message?.includes('S2')) ? 'HIGH' : 
                  filtered.some((a: any) => a.product_id?.includes('4') || a.message?.includes('G2') || a.message?.includes('S1')) ? 'MODERATE' : 'LOW',
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID ENDPOINT 5: Full Report ($0.005) ===
addEntrypoint({
  key: 'full-report',
  description: 'Comprehensive space weather report with all data sources combined',
  input: z.object({
    latitude: z.number().min(-90).max(90).optional(),
    longitude: z.number().min(-180).max(180).optional()
  }),
  price: { amount: 5000 },
  handler: async (ctx) => {
    const [kpCurrent, kpForecast, plasmaRaw, magRaw, alerts, ovation, xrays] = await Promise.all([
      fetchJSON('https://services.swpc.noaa.gov/json/planetary_k_index_1m.json'),
      fetchJSON('https://services.swpc.noaa.gov/products/noaa-planetary-k-index-forecast.json'),
      fetchJSON('https://services.swpc.noaa.gov/products/solar-wind/plasma-5-minute.json'),
      fetchJSON('https://services.swpc.noaa.gov/products/solar-wind/mag-5-minute.json'),
      fetchJSON('https://services.swpc.noaa.gov/products/alerts.json'),
      fetchJSON('https://services.swpc.noaa.gov/json/ovation_aurora_latest.json'),
      fetchJSON('https://services.swpc.noaa.gov/json/goes/primary/xrays-6-hour.json')
    ]);
    
    const latestKp = kpCurrent[kpCurrent.length - 1];
    const kpValue = latestKp?.kp_index || 0;
    const plasma = parseNoaaTable(plasmaRaw);
    const mag = parseNoaaTable(magRaw);
    const forecast = parseNoaaTable(kpForecast);
    const latestPlasma = plasma[plasma.length - 1];
    const latestMag = mag[mag.length - 1];
    const latestXray = xrays[xrays.length - 1];
    
    // Location-specific aurora if provided
    let locationAurora = null;
    if (ctx.input.latitude !== undefined && ctx.input.longitude !== undefined) {
      const prob = getAuroraProbability(ovation, ctx.input.latitude, ctx.input.longitude);
      locationAurora = {
        latitude: ctx.input.latitude,
        longitude: ctx.input.longitude,
        probability: prob,
        visibility: prob >= 30 ? 'Good chance!' : prob >= 15 ? 'Possible' : 'Unlikely'
      };
    }
    
    // Determine overall conditions
    const bzValue = latestMag?.bz_gsm ? parseFloat(latestMag.bz_gsm) : 0;
    const speedValue = latestPlasma?.speed ? parseFloat(latestPlasma.speed) : 0;
    
    const overallRating = 
      kpValue >= 5 ? 'EXCELLENT - Geomagnetic storm in progress!' :
      kpValue >= 4 && bzValue < -5 ? 'VERY GOOD - Active conditions with favorable Bz' :
      kpValue >= 4 ? 'GOOD - Active geomagnetic conditions' :
      kpValue >= 3 && bzValue < 0 ? 'FAIR - Unsettled with some aurora potential' :
      'QUIET - Low aurora activity expected';
    
    return {
      output: {
        overallRating,
        timestamp: new Date().toISOString(),
        geomagnetic: {
          currentKp: kpValue,
          kpTime: latestKp?.time_tag,
          status: kpValue >= 5 ? 'STORM' : kpValue >= 4 ? 'ACTIVE' : kpValue >= 3 ? 'UNSETTLED' : 'QUIET',
          forecast24h: forecast.slice(0, 8).map(f => ({ time: f.time_tag, kp: f.kp }))
        },
        solarWind: {
          speed: latestPlasma?.speed,
          density: latestPlasma?.density,
          temperature: latestPlasma?.temperature,
          bz: latestMag?.bz_gsm,
          bt: latestMag?.bt,
          interpretation: bzValue < -10 ? 'Strongly southward - high aurora potential' :
                         bzValue < -5 ? 'Moderately southward - good aurora potential' :
                         bzValue < 0 ? 'Slightly southward - some aurora potential' :
                         'Northward - reduced aurora potential'
        },
        solarActivity: {
          xrayFlux: latestXray?.flux,
          flareClass: latestXray?.flux ? 
            (latestXray.flux >= 1e-4 ? 'X-class' : 
             latestXray.flux >= 1e-5 ? 'M-class' : 
             latestXray.flux >= 1e-6 ? 'C-class' : 'B-class or lower') : 'Unknown'
        },
        alerts: {
          count: alerts.length,
          recent: alerts.slice(0, 3).map((a: any) => ({
            id: a.product_id,
            issued: a.issue_datetime,
            summary: a.message?.split('\n')[0]
          }))
        },
        locationAurora,
        dataSources: [
          'NOAA SWPC Planetary K-index',
          'NOAA SWPC Solar Wind Plasma',
          'NOAA SWPC Solar Wind Magnetic Field',
          'NOAA SWPC Alerts',
          'NOAA SWPC Ovation Aurora Model',
          'GOES X-ray Flux'
        ]
      }
    };
  },
});

const port = Number(process.env.PORT ?? 3000);
console.log(`🌌 Aurora Oracle running on port ${port}`);
console.log(`Endpoints: overview (free), kp-forecast, aurora-location, solar-wind, alerts, full-report`);

export default { port, fetch: app.fetch };
