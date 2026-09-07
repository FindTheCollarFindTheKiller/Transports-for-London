require('dotenv').config();
const express = require('express');
const path = require('path');
const http = require('http');
const socketIO = require('socket.io');
const { URL } = require('url');
const app = express();
const server = http.createServer(app);
const io = socketIO(server, {
  cors: {
    origin: process.env.CORS_ORIGIN ? process.env.CORS_ORIGIN.split(',') : ["http://localhost:3000"],
    methods: ["GET", "POST"]
  }
});
const PORT = process.env.PORT || 3000;
const localStations = require('./public/stations.json');
const localStationData = require('./public/stations-data.json');
const localTimetables = require('./public/timetables.json');
const localTrainsTracking = require('./public/trains-tracking.json');
const IS_TEST_ENV = process.env.NODE_ENV === 'test';

// TfL API Configuration
const TFL_API_BASE = 'https://api.tfl.gov.uk';
// Using public API without authentication, adding user agent for better compatibility
const TFL_OPTIONS = {
  headers: {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    'Accept': 'application/json'
  }
};

// Strict rate limiting with serialized requests
let lastApiCall = 0;
const API_RATE_LIMIT = 1000; // 1000ms (increased to prevent 429 errors with parallel operations)
const MAX_API_RETRY = 3;
const API_RETRY_DELAY = 2000;
const API_REQUEST_TIMEOUT = 10000;
let lastQueuePromise = Promise.resolve();
const inFlightRequests = new Map();
let retryAfterUntil = 0; // Track rate limit backoff until timestamp

function getRequestKey(path, options = {}) {
  return `${path}|${options.maxRetries ?? MAX_API_RETRY}|${options.requestTimeout ?? API_REQUEST_TIMEOUT}`;
}

function queueApiRequest(path, options = {}) {
  const requestKey = getRequestKey(path, options);
  if (inFlightRequests.has(requestKey)) {
    return inFlightRequests.get(requestKey);
  }

  const requestPromise = lastQueuePromise.catch(() => {}).then(async () => {
    const result = await executeApiRequest(path, 0, options);
    return result;
  });
  lastQueuePromise = requestPromise;

  const trackedPromise = requestPromise.then(
    (result) => {
      inFlightRequests.delete(requestKey);
      return result;
    },
    (error) => {
      inFlightRequests.delete(requestKey);
      throw error;
    }
  );

  inFlightRequests.set(requestKey, trackedPromise);
  trackedPromise.catch(() => {});

  return trackedPromise;
}

function makeApiRequest(path, options = {}) {
  if (IS_TEST_ENV) {
    return Promise.reject(new Error('TfL API disabled during tests'));
  }
  return queueApiRequest(path, options);
}

async function performHttpRequest(url, path, requestTimeout) {
  try {
    const response = await fetch(url, {
      ...TFL_OPTIONS,
      signal: AbortSignal.timeout(requestTimeout)
    });

    if (response.status === 200) {
      const text = await response.text();
      try {
        const parsed = JSON.parse(text);
        console.log(`[${new Date().toLocaleTimeString()}] ✓ Success: ${path} (${Array.isArray(parsed) ? parsed.length : 'object'} items)`);
        retryAfterUntil = 0;
        return parsed;
      } catch (parseError) {
        const error = new Error('Invalid JSON response from TfL API');
        error.isRetryable = true;
        throw error;
      }
    }

    const message = `API returned status ${response.status}`;
    const error = new Error(message);
    error.statusCode = response.status;
    error.isRetryable = response.status === 429 || response.status >= 500;

    if (response.status === 429) {
      const retryAfter = response.headers.get('retry-after');
      if (retryAfter) {
        const backoffMs = isNaN(retryAfter) ? new Date(retryAfter).getTime() - Date.now() : parseInt(retryAfter) * 1000;
        retryAfterUntil = Math.max(retryAfterUntil, Date.now() + backoffMs);
        console.error(`[${new Date().toLocaleTimeString()}] 🚫 Rate limit hit! Backing off until ${new Date(retryAfterUntil).toLocaleTimeString()}`);
      }
    }

    console.log(`[${new Date().toLocaleTimeString()}] ✗ Failed: ${path} (${message})`);
    throw error;
  } catch (e) {
    if (e.statusCode) throw e;

    const isTimeout = e.name === 'TimeoutError' || e.name === 'AbortError';
    const error = new Error(isTimeout ? 'Request timed out' : `Request error for ${path}: ${e.message}`);
    error.isRetryable = true;
    throw error;
  }
}

async function executeApiRequest(path, attempt = 0, options = {}) {
  const maxRetries = options.maxRetries ?? MAX_API_RETRY;
  const requestTimeout = options.requestTimeout ?? API_REQUEST_TIMEOUT;
  const now = Date.now();

  // Handle global rate limit backoff (when we receive 429)
  if (now < retryAfterUntil) {
    const backoffDelay = retryAfterUntil - now;
    console.warn(`[${new Date().toLocaleTimeString()}] ⏸️ Global rate limit backoff for ${backoffDelay}ms`);
    await new Promise(res => setTimeout(res, backoffDelay));
  }

  // Add delay to respect rate limits between requests
  const delay = Math.max(0, API_RATE_LIMIT - (now - lastApiCall));
  if (delay > 0) {
    await new Promise(res => setTimeout(res, delay));
  }
  lastApiCall = Date.now();
  const urlObj = new URL(`${TFL_API_BASE}${path}`);
  if (process.env.TFL_APP_KEY) {
    urlObj.searchParams.append('app_key', process.env.TFL_APP_KEY);
  }
  if (process.env.TFL_APP_ID) {
    urlObj.searchParams.append('app_id', process.env.TFL_APP_ID);
  }
  const url = urlObj.toString();
  console.log(`[${new Date().toLocaleTimeString()}] API Request (attempt ${attempt + 1}): ${path}`);

  try {
    return await performHttpRequest(url, path, requestTimeout);
  } catch (error) {
    if (attempt < maxRetries && (error.isRetryable || error.statusCode === 429 || error.statusCode >= 500)) {
      const retryDelay = error.statusCode === 429 
        ? Math.max(2000, API_RETRY_DELAY * Math.pow(2, attempt)) 
        : API_RETRY_DELAY * Math.pow(2, attempt);
      console.warn(`[${new Date().toLocaleTimeString()}] ⚠️ Retrying ${path} after ${retryDelay}ms (attempt ${attempt + 1}/${maxRetries})`);
      await new Promise(res => setTimeout(res, retryDelay));
      return executeApiRequest(path, attempt + 1, options);
    }
    throw error;
  }
}

// Cache for API data
let cachedLines = null;
let cachedLineStatuses = {};
let cachedAllLineStatuses = null;
let cachedAllArrivals = null;
let cachedStopSearches = {};
let cachedJourneyPlans = {};
let cachedStationLookup = {};
let lastLinesUpdate = 0;
let lastLineStatusUpdate = {};
let lastAllLineStatusesUpdate = 0;
let lastAllArrivalsUpdate = 0;
let lastStopSearchUpdate = {};
let lastJourneyPlanUpdate = {};
const CACHE_DURATION = 600000; // 10 minutes (increased from 5 to reduce API calls)
const LINE_STATUS_CACHE_DURATION = 120000; // 2 minutes (increased from 1 minute)
const STOP_SEARCH_CACHE_DURATION = 600000; // 10 minutes (unchanged - already 5 minutes)
const ALL_ARRIVALS_CACHE_DURATION = 30000; // 30 seconds (increased from 15s)
const JOURNEY_PLAN_CACHE_DURATION = 120000; // 2 minutes

async function fetchFallbackLineStatuses(now) {
  // Fallback: fetch multiple lines simultaneously using comma-separated list
  const fallbackLineIds = Array.from(new Set(Object.values(lineNameToId)));
  const statusMap = {};

  try {
    const lineIdsStr = fallbackLineIds.join(',');
    const statuses = await makeApiRequest(`/Line/${lineIdsStr}/Status`);
    if (Array.isArray(statuses)) {
      statuses.forEach(status => {
        const lineId = (status.id || status.lineId || status.name || '').toString().toLowerCase().replace(/\s+/g, '-');
        if (lineId) {
          statusMap[lineId] = status;
          cachedLineStatuses[lineId] = status;
          lastLineStatusUpdate[lineId] = now;
        }
      });
    }
  } catch (error) {
    console.warn(`Fallback status request failed for batch lines:`, error.message);
  }

  return statusMap;
}

async function fetchAllLineStatuses(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedAllLineStatuses && (now - lastAllLineStatusesUpdate) < LINE_STATUS_CACHE_DURATION) {
    return cachedAllLineStatuses;
  }

  try {
    const data = await makeApiRequest('/Line/Mode/tube/Status');
    if (Array.isArray(data) && data.length > 0) {
      const statusMap = {};
      data.forEach(item => {
        const lineId = (item.id || item.lineId || item.name || '').toString().toLowerCase().replace(/\s+/g, '-');
        if (lineId) {
          statusMap[lineId] = item;
          cachedLineStatuses[lineId] = item;
          lastLineStatusUpdate[lineId] = now;
        }
      });
      cachedAllLineStatuses = statusMap;
    } else if (data && typeof data === 'object') {
      cachedAllLineStatuses = data;
      Object.entries(data).forEach(([lineId, status]) => {
        cachedLineStatuses[lineId] = status;
        lastLineStatusUpdate[lineId] = now;
      });
    }

    lastAllLineStatusesUpdate = now;
    return cachedAllLineStatuses;
  } catch (error) {
    console.warn('Batch line status fetch failed, falling back to individual line requests:', error.message);
  }

  cachedAllLineStatuses = await fetchFallbackLineStatuses(now);
  lastAllLineStatusesUpdate = now;
  return cachedAllLineStatuses;
}

async function fetchAllArrivals(forceRefresh = false) {
  if (IS_TEST_ENV) {
    return [];
  }

  const now = Date.now();
  if (!forceRefresh && cachedAllArrivals && (now - lastAllArrivalsUpdate) < ALL_ARRIVALS_CACHE_DURATION) {
    return cachedAllArrivals;
  }

  const allArrivals = [];
  try {
    const lines = 'bakerloo,central,circle,district,hammersmith-city,jubilee,metropolitan,northern,piccadilly,victoria,waterloo-city';
    const arrivals = await makeApiRequest(`/Line/${lines}/Arrivals`, {
      maxRetries: 1,
      requestTimeout: 10000
    });

    if (Array.isArray(arrivals)) {
      allArrivals.push(...arrivals);
    }
  } catch (error) {
    console.warn('Batch arrival request failed:', error.message);
  }

  cachedAllArrivals = allArrivals;
  lastAllArrivalsUpdate = Date.now();
  return cachedAllArrivals;
}

const lineRouteCache = new Map();
const ROUTE_CACHE_DURATION = 600000; // 10 minutes

async function loadTubeLines() {
  const now = Date.now();
  if (!cachedLines || (now - lastLinesUpdate) > CACHE_DURATION) {
    console.log('Fetching lines from TfL API...');
    try {
      cachedLines = await makeApiRequest('/Line/Mode/tube,overground');
      lastLinesUpdate = now;
      console.log(`Successfully fetched ${cachedLines.length} lines from TfL`);
    } catch (apiError) {
      console.log('TfL API unavailable, using local data');
      const stations = require('./public/stations.json');
      cachedLines = Object.keys(stations).map(line => ({ name: line, id: line.toLowerCase() }));
      lastLinesUpdate = now;
    }
  }
  return cachedLines;
}

// Middleware
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Line color mapping
const lineColorMap = {
  'Bakerloo': '#B36305',
  'Central': '#E32017',
  'Circle': '#FFD300',
  'District': '#00782A',
  'Hammersmith': '#F3A9BB',
  'Jubilee': '#A0A5A9',
  'Metropolitan': '#9B0056',
  'Northern': '#000000',
  'Piccadilly': '#003688',
  'Victoria': '#0098D4',
  'Waterloo': '#95CDBA'
};

const precomputedLineColors = Object.entries(lineColorMap).map(([line, color]) => ({
  line: line.toLowerCase(),
  color
}));

function getLineColor(lineName) {
  if (!lineName) return '#667eea';
  const normalized = lineName.toLowerCase();
  for (const { line, color } of precomputedLineColors) {
    if (normalized.includes(line)) {
      return color;
    }
  }
  return '#667eea';
}

// TfL line name mapping - comprehensive mapping for all tube lines
const tflLineNameMap = {
  'waterloo-city': 'Waterloo',
  'hammersmith-city': 'Hammersmith',
  'piccadilly': 'Piccadilly',
  'victoria': 'Victoria',
  'metropolitan': 'Metropolitan',
  'district': 'District',
  'central': 'Central',
  'bakerloo': 'Bakerloo',
  'circle': 'Circle',
  'northern': 'Northern',
  'jubilee': 'Jubilee',
  'dlr': 'DLR',
  'tflrail': 'TFL Rail'
};

// Reverse mapping for normalizing line names
const lineNameToId = {
  'Waterloo': 'waterloo-city',
  'Hammersmith': 'hammersmith-city',
  'Piccadilly': 'piccadilly',
  'Victoria': 'victoria',
  'Metropolitan': 'metropolitan',
  'District': 'district',
  'Central': 'central',
  'Bakerloo': 'bakerloo',
  'Circle': 'circle',
  'Northern': 'northern',
  'Jubilee': 'jubilee'
};

let localStationGraph = null;

function canonicalizeStationName(value) {
  return (value || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/'/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function createLocalStationGraph() {
  if (localStationGraph) {
    return localStationGraph;
  }

  localStationGraph = {};
  Object.entries(localTimetables).forEach(([lineName, data]) => {
    const stations = Array.isArray(data?.stations) ? data.stations : [];
    stations.forEach((station, index) => {
      localStationGraph[station] = localStationGraph[station] || [];

      const addEdge = (neighbor) => {
        if (!neighbor) return;
        if (!localStationGraph[station].some(edge => edge.station === neighbor && edge.line === lineName)) {
          localStationGraph[station].push({ station: neighbor, line: lineName });
        }
      };

      addEdge(stations[index - 1]);
      addEdge(stations[index + 1]);
    });
  });

  return localStationGraph;
}

let canonicalizedStationCache = null;
let stationExactMatchMap = null;

function getCanonicalizedStations() {
  if (canonicalizedStationCache) return canonicalizedStationCache;
  const stationNames = Object.keys(createLocalStationGraph());
  canonicalizedStationCache = stationNames.map(station => ({
    original: station,
    canonicalized: canonicalizeStationName(station)
  }));

  stationExactMatchMap = new Map();
  for (let i = 0; i < canonicalizedStationCache.length; i++) {
    const s = canonicalizedStationCache[i];
    if (!stationExactMatchMap.has(s.canonicalized)) {
      stationExactMatchMap.set(s.canonicalized, s.original);
    }
  }

  return canonicalizedStationCache;
}

function normalizeStationName(query) {
  if (!query || !query.trim()) return null;
  const normalized = canonicalizeStationName(query);
  const stations = getCanonicalizedStations();

  if (stationExactMatchMap.has(normalized)) {
    return stationExactMatchMap.get(normalized);
  }

  let includesMatch = null;

  for (let i = 0; i < stations.length; i++) {
    const station = stations[i];
    if (station.canonicalized.startsWith(normalized)) {
      return station.original;
    }
    if (!includesMatch && station.canonicalized.includes(normalized)) {
      includesMatch = station.original;
    }
  }

  return includesMatch;
}


class MinHeap {
  constructor(compare) {
    this.heap = [];
    this.compare = compare;
  }
  push(item) {
    this.heap.push(item);
    this._siftUp(this.heap.length - 1);
  }
  pop() {
    if (this.heap.length === 0) return null;
    if (this.heap.length === 1) return this.heap.pop();
    const top = this.heap[0];
    this.heap[0] = this.heap.pop();
    this._siftDown(0);
    return top;
  }
  get length() { return this.heap.length; }
  _siftUp(index) {
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (this.compare(this.heap[index], this.heap[parent]) < 0) {
        const temp = this.heap[index];
        this.heap[index] = this.heap[parent];
        this.heap[parent] = temp;
        index = parent;
      } else break;
    }
  }
  _siftDown(index) {
    const length = this.heap.length;
    while (true) {
      let left = 2 * index + 1, right = 2 * index + 2, smallest = index;
      if (left < length && this.compare(this.heap[left], this.heap[smallest]) < 0) smallest = left;
      if (right < length && this.compare(this.heap[right], this.heap[smallest]) < 0) smallest = right;
      if (smallest !== index) {
        const temp = this.heap[index];
        this.heap[index] = this.heap[smallest];
        this.heap[smallest] = temp;
        index = smallest;
      } else break;
    }
  }
}

function findLocalRoutesBetweenStations(origin, destination, maxRoutes = 4) {
  const graph = createLocalStationGraph();
  const start = normalizeStationName(origin);
  const end = normalizeStationName(destination);
  if (!start || !end) {
    return [];
  }

  const compareRoutes = (a, b) => {
    if (a.transfers !== b.transfers) return a.transfers - b.transfers;
    if (a.stops !== b.stops) return a.stops - b.stops;
    return 0;
  };

  const queue = new MinHeap(compareRoutes);
  queue.push({
    station: start,
    line: null,
    path: [{ station: start, line: null }],
    transfers: 0,
    stops: 0
  });
  const visited = new Map();
  const solutions = [];
  const maxStops = 80;

  while (queue.length > 0 && solutions.length < maxRoutes) {
    const current = queue.pop();

    if (current.stops > maxStops) {
      continue;
    }

    if (current.station === end) {
      solutions.push(current);
      continue;
    }

    for (const edge of graph[current.station] || []) {
      const nextTransfers = current.line === null || current.line === edge.line ? current.transfers : current.transfers + 1;
      const nextStops = current.stops + 1;
      const key = `${edge.station}|${edge.line}`;
      let bests = visited.get(key);
      if (!bests) {
        bests = [];
        visited.set(key, bests);
      }

      let isDominated = false;
      for (let i = 0; i < bests.length; i++) {
        if (bests[i].transfers <= nextTransfers && bests[i].stops <= nextStops) {
          isDominated = true;
          break;
        }
      }

      if (isDominated) {
        continue;
      }

      for (let i = bests.length - 1; i >= 0; i--) {
        if (bests[i].transfers >= nextTransfers && bests[i].stops >= nextStops) {
          bests.splice(i, 1);
        }
      }

      bests.push({ transfers: nextTransfers, stops: nextStops });
      queue.push({
        station: edge.station,
        line: edge.line,
        path: [...current.path, { station: edge.station, line: edge.line }],
        transfers: nextTransfers,
        stops: nextStops
      });
    }
  }

  return solutions.sort(compareRoutes);
}

function buildSegmentsFromPath(path) {
  if (!Array.isArray(path) || path.length < 2) {
    return [];
  }

  const segments = [];
  let segment = { line: path[1]?.line || 'Unknown', stations: [path[0].station] };

  for (let i = 1; i < path.length; i += 1) {
    const step = path[i];
    if (step.line !== segment.line) {
      segments.push(segment);
      segment = { line: step.line || 'Unknown', stations: [path[i - 1].station] };
    }
    segment.stations.push(step.station);
  }

  if (segment.stations.length) {
    segments.push(segment);
  }

  return segments.map(item => ({
    line: item.line,
    stations: item.stations,
    stopCount: Math.max(0, item.stations.length - 1),
    instruction: `${item.line} line from ${item.stations[0]} to ${item.stations[item.stations.length - 1]}`
  }));
}

function calculateRouteDuration(stops) {
  return Math.max(1, stops * 2);
}

function generateRouteSummary(transfers) {
  return transfers === 0
    ? 'Direct route from timetable data'
    : `${transfers} transfer${transfers === 1 ? '' : 's'} from timetable data`;
}

function formatLocalRoute(route, index, origin, destination) {
  return {
    id: `local-${index + 1}`,
    source: 'local',
    origin: route.path[0]?.station || origin,
    destination: route.path[route.path.length - 1]?.station || destination,
    durationMinutes: calculateRouteDuration(route.stops),
    transfers: route.transfers,
    stops: route.stops,
    summary: generateRouteSummary(route.transfers),
    warnings: ['Live TfL journey data unavailable. Showing timetable-based route.'],
    segments: buildSegmentsFromPath(route.path),
    path: route.path
  };
}

function buildLocalJourneyResponse(origin, destination) {
  const routes = findLocalRoutesBetweenStations(origin, destination, 4).map((route, index) =>
    formatLocalRoute(route, index, origin, destination)
  );

  return {
    routes,
    source: 'local',
    origin: normalizeStationName(origin) || origin,
    destination: normalizeStationName(destination) || destination,
    warnings: routes.length ? ['Live TfL journey data unavailable. Showing timetable-based route.'] : []
  };
}

async function resolveStopPoint(query) {
  const normalizedQuery = canonicalizeStationName(query);
  if (!normalizedQuery) {
    return null;
  }

  if (cachedStationLookup[normalizedQuery]) {
    return cachedStationLookup[normalizedQuery];
  }

  const results = await makeApiRequest(`/StopPoint/Search?query=${encodeURIComponent(query)}&modes=tube,overground`);
  const matches = Array.isArray(results?.matches) ? results.matches : [];
  const mappedMatches = matches.map(match => ({ match, canonicalName: canonicalizeStationName(match.name) }));

  const exactMatch = mappedMatches.find(m => m.canonicalName === normalizedQuery);
  const prefixMatch = mappedMatches.find(m => m.canonicalName.startsWith(normalizedQuery));
  const includesMatch = mappedMatches.find(m => m.canonicalName.includes(normalizedQuery));

  const preferredMatch = exactMatch?.match || prefixMatch?.match || includesMatch?.match || matches[0] || null;

  if (!preferredMatch) {
    return null;
  }

  cachedStationLookup[normalizedQuery] = preferredMatch;
  return preferredMatch;
}

function getJourneyLocation(stopPoint, fallbackName) {
  if (typeof stopPoint?.lat === 'number' && typeof stopPoint?.lon === 'number') {
    return `${stopPoint.lat},${stopPoint.lon}`;
  }

  if (stopPoint?.id) {
    return stopPoint.id;
  }

  return fallbackName;
}

function mapTfLJourney(journey, index) {
  const legs = Array.isArray(journey?.legs) ? journey.legs : [];
  const segments = legs.map((leg, legIndex) => {
    const routeName = leg.routeOptions?.[0]?.name || leg.lineString || leg.mode?.name || 'Tube';
    const departure = leg.departurePoint?.commonName || leg.instruction?.summary || 'Start';
    const arrival = leg.arrivalPoint?.commonName || 'End';
    const pathStops = Array.isArray(leg.path?.stopPoints) && leg.path.stopPoints.length > 0
      ? leg.path.stopPoints.map(stop => stop.name).filter(Boolean)
      : [departure, arrival];
    const stations = pathStops[0] === departure ? pathStops : [departure, ...pathStops];
    if (stations[stations.length - 1] !== arrival) {
      stations.push(arrival);
    }

    return {
      line: routeName,
      stations,
      stopCount: Math.max(0, stations.length - 1),
      instruction: leg.instruction?.summary || `${routeName} from ${departure} to ${arrival}`,
      mode: leg.mode?.name || null,
      departureTime: leg.departureTime || null,
      arrivalTime: leg.arrivalTime || null,
      legIndex
    };
  });

  const origin = legs[0]?.departurePoint?.commonName || null;
  const destination = legs[legs.length - 1]?.arrivalPoint?.commonName || null;
  const warnings = Array.isArray(journey?.fare?.fareZones) && journey.fare.fareZones.length === 0
    ? ['Fare information unavailable for this option.']
    : [];

  return {
    id: `tfl-${index + 1}`,
    source: 'tfl',
    origin,
    destination,
    durationMinutes: Number(journey?.duration) || 0,
    transfers: Math.max(0, segments.filter(segment => (segment.mode || '').toLowerCase() !== 'walking').length - 1),
    stops: segments.reduce((total, segment) => total + segment.stopCount, 0),
    summary: journey?.summary || `${Number(journey?.duration) || 0} min journey`,
    departureTime: legs[0]?.departureTime || null,
    arrivalTime: legs[legs.length - 1]?.arrivalTime || null,
    warnings,
    segments,
    path: segments.flatMap((segment, segmentIndex) => segment.stations.map((station, stationIndex) => ({
      station,
      line: segmentIndex === 0 && stationIndex === 0 ? null : segment.line
    })))
  };
}

async function fetchJourneyPlan(origin, destination) {
  const cacheKey = `${origin.trim().toLowerCase()}|${destination.trim().toLowerCase()}`;
  const now = Date.now();

  if (IS_TEST_ENV) {
    const fallback = buildLocalJourneyResponse(origin, destination);
    cachedJourneyPlans[cacheKey] = fallback;
    lastJourneyPlanUpdate[cacheKey] = now;
    return fallback;
  }

  if (cachedJourneyPlans[cacheKey] && (now - lastJourneyPlanUpdate[cacheKey]) < JOURNEY_PLAN_CACHE_DURATION) {
    return cachedJourneyPlans[cacheKey];
  }

  try {
    const [fromStop, toStop] = await Promise.all([
      resolveStopPoint(origin),
      resolveStopPoint(destination)
    ]);

    const normalizedOrigin = normalizeStationName(origin) || fromStop?.name || origin;
    const normalizedDestination = normalizeStationName(destination) || toStop?.name || destination;

    if (!normalizedOrigin || !normalizedDestination) {
      throw new Error('Could not resolve station names');
    }

    const journeyFrom = getJourneyLocation(fromStop, normalizedOrigin);
    const journeyTo = getJourneyLocation(toStop, normalizedDestination);
    const journeyData = await makeApiRequest(`/Journey/JourneyResults/${encodeURIComponent(journeyFrom)}/to/${encodeURIComponent(journeyTo)}?mode=tube,overground&journeyPreference=LeastTime`);
    const routes = Array.isArray(journeyData?.journeys)
      ? journeyData.journeys.slice(0, 4).map(mapTfLJourney).filter(route => route.segments.length > 0)
      : [];

    if (!routes.length) {
      throw new Error('TfL journey API returned no routes');
    }

    const payload = {
      routes,
      source: 'tfl',
      origin: normalizedOrigin,
      destination: normalizedDestination,
      warnings: []
    };

    cachedJourneyPlans[cacheKey] = payload;
    lastJourneyPlanUpdate[cacheKey] = now;
    return payload;
  } catch (error) {
    console.warn('Falling back to local journey planning:', error.message);
    const fallback = buildLocalJourneyResponse(origin, destination);
    cachedJourneyPlans[cacheKey] = fallback;
    lastJourneyPlanUpdate[cacheKey] = now;
    return fallback;
  }
}

// Routes
app.get('/api/stations', (req, res) => {
  try {
    res.json(localStations);
  } catch (error) {
    console.error('Error loading stations:', error);
    res.status(500).json({ error: 'Failed to load stations' });
  }
});

app.get('/api/lines', async (req, res) => {
  try {
    // Get tube lines from TfL API
    const now = Date.now();
    if (!cachedLines || (now - lastLinesUpdate) > CACHE_DURATION) {
      console.log('Fetching lines from TfL API...');
      try {
        const lines = await makeApiRequest('/Line/Mode/tube,overground');
        if (!Array.isArray(lines)) {
          throw new Error('Unexpected TfL lines response');
        }
        // Enhance with local line data
        const enhancedLines = lines.map(line => ({
          ...line,
          id: line.id || line.name?.toLowerCase().replace(/\s+/g, '-'),
          displayName: tflLineNameMap[line.id?.toLowerCase()] || line.name,
          color: getLineColor(line.name || line.id)
        }));
        cachedLines = enhancedLines;
        lastLinesUpdate = now;
        console.log(`Successfully fetched ${enhancedLines.length} lines from TfL`);
      } catch (apiError) {
        console.warn('TfL API /Line/Mode/tube unavailable, using local data:', apiError.message);
        // Fallback to local data
        const localLines = [
          { name: 'Bakerloo', id: 'bakerloo', displayName: 'Bakerloo', color: '#B36305' },
          { name: 'Central', id: 'central', displayName: 'Central', color: '#E32017' },
          { name: 'Circle', id: 'circle', displayName: 'Circle', color: '#FFD300' },
          { name: 'District', id: 'district', displayName: 'District', color: '#00782A' },
          { name: 'Hammersmith', id: 'hammersmith-city', displayName: 'Hammersmith', color: '#F3A9BB' },
          { name: 'Jubilee', id: 'jubilee', displayName: 'Jubilee', color: '#A0A5A9' },
          { name: 'Metropolitan', id: 'metropolitan', displayName: 'Metropolitan', color: '#9B0056' },
          { name: 'Northern', id: 'northern', displayName: 'Northern', color: '#000000' },
          { name: 'Piccadilly', id: 'piccadilly', displayName: 'Piccadilly', color: '#003688' },
          { name: 'Victoria', id: 'victoria', displayName: 'Victoria', color: '#0098D4' },
          { name: 'Waterloo', id: 'waterloo-city', displayName: 'Waterloo', color: '#95CDBA' }
        ];
        cachedLines = localLines;
        lastLinesUpdate = now;
      }
    }
    res.json(cachedLines);
  } catch (error) {
    console.error('Error in /api/lines:', error);
    res.status(500).json({ error: 'Failed to load lines' });
  }
});

app.get('/api/line/:lineId/status', async (req, res) => {
  const { lineId } = req.params;
  try {
    const now = Date.now();

    if (cachedLineStatuses[lineId] && (now - lastLineStatusUpdate[lineId]) < LINE_STATUS_CACHE_DURATION) {
      return res.json(cachedLineStatuses[lineId]);
    }

    const allStatuses = await fetchAllLineStatuses();
    if (allStatuses && allStatuses[lineId]) {
      return res.json(allStatuses[lineId]);
    }

    const status = await makeApiRequest(`/Line/${lineId}/Status`, { priority: true });
    cachedLineStatuses[lineId] = status;
    lastLineStatusUpdate[lineId] = now;
    res.json(status);
  } catch (error) {
    console.error('Error fetching line status for', lineId, error.message);

    if (cachedLineStatuses[lineId]) {
      console.log('Returning cached line status due to API error');
      return res.json(cachedLineStatuses[lineId]);
    }

    console.warn(`Returning empty status for ${lineId} due to API error`);
    return res.json([]);
  }
});

function summarizeStatuses(statusMap) {
  const summary = { healthy: 0, minor: 0, disrupted: 0, unknown: 0, total: 0 };

  Object.values(statusMap).forEach(statusData => {
    const statusInfo = Array.isArray(statusData) ? statusData[0] : statusData;
    const description = statusInfo?.lineStatuses?.[0]?.statusSeverityDescription || statusInfo?.statusSeverityDescription || '';
    const normalized = (description || '').toLowerCase();

    if (normalized.includes('good service')) {
      summary.healthy += 1;
    } else if (normalized.includes('minor') || normalized.includes('reduced') || normalized.includes('part suspension') || normalized.includes('planned closure')) {
      summary.minor += 1;
    } else if (normalized.includes('severe') || normalized.includes('major') || normalized.includes('suspended') || normalized.includes('disrupted') || normalized.includes('closure')) {
      summary.disrupted += 1;
    } else {
      summary.unknown += 1;
    }

    summary.total += 1;
  });

  return summary;
}

app.get('/api/status/summary', async (req, res) => {
  try {
    const forceRefresh = req.query.forceRefresh === 'true';
    const statuses = await fetchAllLineStatuses(forceRefresh);
    const summary = summarizeStatuses(statuses || cachedLineStatuses);
    const lastUpdated = Math.max(...Object.values(lastLineStatusUpdate), Date.now());
    return res.json({ summary, lastUpdated });
  } catch (error) {
    console.error('Error fetching status summary:', error.message);
    const summary = summarizeStatuses(cachedLineStatuses);
    const lastUpdated = Math.max(...Object.values(lastLineStatusUpdate), Date.now());
    res.status(200).json({ summary, lastUpdated, warning: 'Partial summary from cache' });
  }
});

app.get('/api/service-alerts', async (req, res) => {
  try {
    const statuses = await fetchAllLineStatuses();
    const alerts = Object.entries(statuses || cachedLineStatuses).flatMap(([lineId, statusData]) => {
      const statusInfo = Array.isArray(statusData) ? statusData[0] : statusData;
      const line = tflLineNameMap[lineId] || statusInfo?.name || lineId;
      const lineSeverity = statusInfo?.lineStatuses?.[0]?.statusSeverityDescription || statusInfo?.statusSeverityDescription || 'Unknown';
      const reason = statusInfo?.lineStatuses?.[0]?.reason || statusInfo?.reason || 'No details available';
      const normalized = (lineSeverity || '').toLowerCase();
      const isAlert = normalized.includes('minor') || normalized.includes('reduced') || normalized.includes('part suspension') || normalized.includes('planned closure') || normalized.includes('severe') || normalized.includes('major') || normalized.includes('suspended') || normalized.includes('disrupted') || normalized.includes('closure');
      if (!isAlert) return [];
      const severity = normalized.includes('severe') || normalized.includes('major') || normalized.includes('suspended') || normalized.includes('disrupted') || normalized.includes('closure') ? 'disrupted' : 'minor';
      return [{ line, lineId, status: lineSeverity, severity, reason }];
    });

    res.json({ alerts, lastUpdated: Date.now() });
  } catch (error) {
    console.error('Error fetching service alerts:', error.message);
    res.status(500).json({ error: 'Unable to fetch service alerts' });
  }
});

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', uptime: process.uptime(), timestamp: Date.now() });
});

// Batch endpoint - fetch all line statuses efficiently
app.get('/api/lines/all-statuses', async (req, res) => {
  try {
    const statuses = await fetchAllLineStatuses();
    if (statuses && Object.keys(statuses).length > 0) {
      return res.json(statuses);
    }
    if (Object.keys(cachedLineStatuses).length > 0) {
      return res.json(cachedLineStatuses);
    }
    res.status(500).json({ error: 'Failed to fetch line statuses' });
  } catch (error) {
    console.error('Error fetching all line statuses:', error.message);
    if (Object.keys(cachedLineStatuses).length > 0) {
      return res.json(cachedLineStatuses);
    }
    res.status(500).json({ error: 'Failed to fetch line statuses' });
  }
});

app.get('/api/line/:lineId/route', async (req, res) => {
  try {
    const { lineId } = req.params;
    const direction = req.query.direction || 'all';
    const cacheKey = `${lineId}:${direction}`;
    const cached = lineRouteCache.get(cacheKey);
    if (cached && (Date.now() - cached.timestamp) < ROUTE_CACHE_DURATION) {
      return res.json({ routeSegments: cached.data });
    }

    const routeSequence = await makeApiRequest(`/Line/${encodeURIComponent(lineId)}/Route/Sequence/${direction}`);
    if (!routeSequence || !Array.isArray(routeSequence.lineStrings)) {
      throw new Error('Invalid route sequence response');
    }

    const routeSegments = routeSequence.lineStrings.flatMap((routeString) => {
      try {
        const parsed = JSON.parse(routeString);
        if (!Array.isArray(parsed)) return [];
        return parsed
          .filter(segment => Array.isArray(segment))
          .map(segment => segment
            .filter(point => Array.isArray(point) && point.length >= 2)
            .map(point => ({ lat: point[1], lon: point[0] }))
          )
          .filter(segment => segment.length >= 2);
      } catch (e) {
        console.warn(`Failed to parse route string for line ${lineId}:`, e.message);
        return [];
      }
    }).filter(segment => segment.length >= 2);

    lineRouteCache.set(cacheKey, { timestamp: Date.now(), data: routeSegments });
    res.json({ routeSegments });
  } catch (error) {
    console.error('Error fetching line route:', error.message);
    res.status(500).json({ error: 'Failed to fetch line route', message: error.message });
  }
});

app.get('/api/stoppoint/search', async (req, res) => {
  try {
    const { query } = req.query;
    if (!query) {
      return res.status(400).json({ error: 'Query parameter required' });
    }
    
    const cacheKey = query.toLowerCase().trim();
    const now = Date.now();
    
    // Check cache
    if (cachedStopSearches[cacheKey] && (now - lastStopSearchUpdate[cacheKey]) < STOP_SEARCH_CACHE_DURATION) {
      return res.json(cachedStopSearches[cacheKey]);
    }
    
    const queryString = `/StopPoint/Search?query=${encodeURIComponent(query)}&modes=tube,overground`;
    const results = await makeApiRequest(queryString);
    
    // Enhance results with local line information
    if (results && results.matches) {
      results.matches = results.matches.map(match => {
        const localStationInfo = localStationData.stations && localStationData.stations[match.name];
        
        if (localStationInfo) {
          match.lines = localStationInfo.lines || [];
          match.zone = localStationInfo.zone || 1;
        }
        
        return match;
      });
    }
    
    // Cache the result
    cachedStopSearches[cacheKey] = results;
    lastStopSearchUpdate[cacheKey] = now;
    
    res.json(results);
  } catch (error) {
    console.error('Error searching stops:', error.message);
    
    // Return cached data if available
    const cacheKey = req.query.query?.toLowerCase().trim();
    if (cacheKey && cachedStopSearches[cacheKey]) {
      console.log('Returning cached stop search results due to API error');
      return res.json(cachedStopSearches[cacheKey]);
    }
    
    res.json({ matches: [] });
  }
});

app.get('/api/stoppoint/:stopId/arrivals', async (req, res) => {
  try {
    const { stopId } = req.params;
    const arrivals = await makeApiRequest(`/StopPoint/${stopId}/Arrivals`);
    if (!Array.isArray(arrivals)) {
      throw new Error('Unexpected arrivals response');
    }
    const sorted = arrivals
      .sort((a, b) => (a.timeToStation || 0) - (b.timeToStation || 0))
      .slice(0, 10);
    res.json(sorted);
  } catch (error) {
    console.error('Error fetching arrivals:', error.message);
    res.json([]);
  }
});

app.get('/api/journey-plan', async (req, res) => {
  try {
    const { from, to } = req.query;
    if (!from || !to) {
      return res.status(400).json({ error: 'Both from and to query parameters are required' });
    }

    const payload = await fetchJourneyPlan(String(from), String(to));
    res.json(payload);
  } catch (error) {
    console.error('Error planning journey:', error.message);
    res.status(500).json({ error: 'Failed to plan journey' });
  }
});

function normalizeCrowding(crowding) {
  if (!crowding || typeof crowding !== 'object') {
    return 'Moderate';
  }
  // TfL crowding data might be in different format
  // For now, return moderate as default
  return 'Moderate';
}

function mapArrivalToTrain(arrival) {
  const timeToStation = Number(arrival.timeToStation) || 0;
  const progress = Math.min(100, Math.max(0, 100 - Math.round((timeToStation / 120) * 100)));
  
  // Map TfL lineId to our line names - handle both ID and display name
  let lineName = arrival.lineName || 'Unknown';
  
  // Try to map from lineId first
  if (arrival.lineId) {
    const normalized = arrival.lineId.toLowerCase();
    lineName = tflLineNameMap[normalized] || arrival.lineName || 'Unknown';
  }
  
  // Ensure lineName is properly capitalized
  if (lineName && lineName !== 'Unknown') {
    lineName = lineName.charAt(0).toUpperCase() + lineName.slice(1).toLowerCase();
  }
  
  return {
    id: arrival.vehicleId || `${arrival.lineId}-${arrival.platformName || arrival.stationName || arrival.towards}-${arrival.destinationName}`.replace(/\s+/g, '_'),
    line: lineName,
    lineId: arrival.lineId || 'unknown',
    destination: arrival.destinationName || arrival.towards || 'Unknown',
    nextStation: arrival.stationName || arrival.platformName || arrival.towards || 'Next stop',
    currentPosition: 1,
    progress,
    status: timeToStation <= 30 ? 'Due' : 'Running',
    passengers: normalizeCrowding(arrival.crowding),
    timeToStation,
    expectedArrival: arrival.expectedArrival,
    stopPointId: arrival.stopPointId,
    platformName: arrival.platformName || 'TBC'
  };
}

async function fetchLiveTfLTrains(forceRefresh = false) {
  try {
    const allArrivals = await fetchAllArrivals(forceRefresh);

    if (!Array.isArray(allArrivals) || allArrivals.length === 0) {
      console.log('No arrivals from TfL, using fallback data');
      const fallback = require('./public/trains-tracking.json');
      return fallback.trains;
    }

    const trains = allArrivals
      .sort((a, b) => (a.timeToStation || 0) - (b.timeToStation || 0))
      .slice(0, 150)
      .map(mapArrivalToTrain);

    console.log(`Returning ${trains.length} trains from TfL API`);
    return trains;
  } catch (error) {
    console.error('Error fetching live trains from TfL:', error.message);
    return localTrainsTracking.trains;
  }
}

const LIVE_TRAIN_CACHE_DURATION = 30000;
let liveTrainCache = { trains: localTrainsTracking.trains };
let liveTrainCacheUpdatedAt = 0;
let liveTrainRefreshPromise = null;

async function refreshLiveTrainCache(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && Array.isArray(liveTrainCache?.trains) && (now - liveTrainCacheUpdatedAt) < LIVE_TRAIN_CACHE_DURATION) {
    return liveTrainCache;
  }

  if (liveTrainRefreshPromise) {
    return liveTrainRefreshPromise;
  }

  liveTrainRefreshPromise = (async () => {
    const trains = await fetchLiveTfLTrains(forceRefresh);
    liveTrainCache = { trains };
    liveTrainCacheUpdatedAt = Date.now();
    return liveTrainCache;
  })().catch((error) => {
    console.error('Error refreshing live train cache:', error.message);
    if (!liveTrainCache || !Array.isArray(liveTrainCache.trains)) {
      liveTrainCache = localTrainsTracking;
      liveTrainCacheUpdatedAt = Date.now();
    }
    return liveTrainCache;
  }).finally(() => {
    liveTrainRefreshPromise = null;
  });

  return liveTrainRefreshPromise;
}

app.get('/api/live-trains', async (req, res) => {
  try {
    const forceRefresh = req.query.forceRefresh === 'true';
    const data = await refreshLiveTrainCache(forceRefresh);
    res.json(data);
  } catch (error) {
    console.error('Error fetching live trains from TfL:', error.message);
    res.json(localTrainsTracking);
  }
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Global error handler
app.use((err, req, res, _next) => {
  console.error('Unhandled express error:', err);
  if (!res.headersSent) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

process.on('uncaughtException', (error) => {
  console.error('Uncaught exception:', error);
});

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection:', reason);
});

// WebSocket connection for live updates
let trainUpdateInterval = null;

io.on('connection', async (socket) => {
  console.log('New client connected:', socket.id);

  const data = await refreshLiveTrainCache();
  socket.emit('initial-trains', data);

  if (!trainUpdateInterval) {
    trainUpdateInterval = setInterval(async () => {
      try {
        const data = await refreshLiveTrainCache();
        io.emit('train-update', data);
      } catch (error) {
        console.error('Error updating trains:', error.message);
      }
    }, 30000); // Increased from 15s to 30s to reduce API call frequency
  }

  socket.on('disconnect', () => {
    console.log('Client disconnected:', socket.id);
    if (io.engine.clientsCount === 0 && trainUpdateInterval) {
      clearInterval(trainUpdateInterval);
      trainUpdateInterval = null;
    }
  });
});

// Start Server
if (process.env.NODE_ENV !== 'test') {
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Server is running on port ${PORT}`);
    console.log('Integrating with TfL API for real-time data...');
  });
}


const _testUtils = {
  setCachedLineStatus: (lineId, status) => {
    cachedLineStatuses[lineId] = status;
    lastLineStatusUpdate[lineId] = 0;
  }
};
module.exports = { app, server, io, normalizeStationName, mapArrivalToTrain, ..._testUtils };
