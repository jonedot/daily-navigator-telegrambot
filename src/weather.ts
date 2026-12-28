import type { ToolRegistry } from "./llm";
import type { Env } from "./types";

const OPEN_METEO_FORECAST_URL = "https://api.open-meteo.com/v1/forecast";
const OPEN_METEO_GEOCODING_URL = "https://geocoding-api.open-meteo.com/v1/search";
const REVERSE_GEOCODING_URL = "https://nominatim.openstreetmap.org/reverse";

export const DEFAULT_LOCATION: ActiveLocation = {
  name: "Jakarta",
  latitude: -6.2,
  longitude: 106.8166,
};

const ACTIVE_LOCATION_TTL_SECONDS = 12 * 60 * 60;
const AWAITING_LOCATION_TTL_SECONDS = 15 * 60;
const WEATHER_FETCH_TIMEOUT_MS = 10_000;

export interface ActiveLocation {
  name: string;
  latitude: number;
  longitude: number;
}

interface OpenMeteoGeocodingResponse {
  results?: Array<{
    name?: string;
    latitude?: number;
    longitude?: number;
    admin1?: string;
    admin2?: string;
    country?: string;
  }>;
}

interface ReverseGeocodingResponse {
  name?: string;
  display_name?: string;
  address?: {
    neighbourhood?: string;
    suburb?: string;
    city_district?: string;
    city?: string;
    town?: string;
    village?: string;
    municipality?: string;
    county?: string;
    state?: string;
    country?: string;
  };
}

interface OpenMeteoForecastResponse {
  current?: {
    temperature_2m?: number | null;
    relative_humidity_2m?: number | null;
    apparent_temperature?: number | null;
    rain?: number | null;
    showers?: number | null;
    precipitation?: number | null;
    weather_code?: number | null;
  };
  daily?: {
    time?: string[];
    weather_code?: Array<number | null>;
    temperature_2m_max?: Array<number | null>;
    temperature_2m_min?: Array<number | null>;
    apparent_temperature_max?: Array<number | null>;
    precipitation_probability_max?: Array<number | null>;
    uv_index_max?: Array<number | null>;
  };
  hourly?: {
    time?: string[];
    precipitation_probability?: Array<number | null>;
  };
}

export function getActiveLocationKey(chatId: number | string): string {
  return `active_location:${chatId}`;
}

export function getAwaitingLocationKey(chatId: number | string): string {
  return `awaiting_location:${chatId}`;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

async function fetchWithTimeout(url: string): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), WEATHER_FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Returns the stored location override for a chat, or the default
 * location when no valid override exists.
 */
export async function getActiveLocation(
  env: Env,
  chatId: number | string,
): Promise<ActiveLocation> {
  try {
    const stored = await env.CHAT_HISTORY.get<ActiveLocation>(
      getActiveLocationKey(chatId),
      "json",
    );
    if (
      stored &&
      typeof stored.name === "string" &&
      stored.name.trim() &&
      isFiniteNumber(stored.latitude) &&
      isFiniteNumber(stored.longitude)
    ) {
      return {
        name: stored.name.trim(),
        latitude: stored.latitude,
        longitude: stored.longitude,
      };
    }
  } catch (error) {
    console.warn("Failed to load active location from KV:", error);
  }

  return { ...DEFAULT_LOCATION };
}

/**
 * Stores a location override for 12 hours, after which briefings
 * automatically fall back to the default location.
 */
export async function saveActiveLocation(
  env: Env,
  chatId: number | string,
  location: ActiveLocation,
): Promise<void> {
  await env.CHAT_HISTORY.put(
    getActiveLocationKey(chatId),
    JSON.stringify(location),
    { expirationTtl: ACTIVE_LOCATION_TTL_SECONDS },
  );
}

export async function setAwaitingLocation(
  env: Env,
  chatId: number | string,
): Promise<void> {
  await env.CHAT_HISTORY.put(getAwaitingLocationKey(chatId), "1", {
    expirationTtl: AWAITING_LOCATION_TTL_SECONDS,
  });
}

export async function isAwaitingLocation(
  env: Env,
  chatId: number | string,
): Promise<boolean> {
  try {
    const pending = await env.CHAT_HISTORY.get(
      getAwaitingLocationKey(chatId),
      "text",
    );
    return pending !== null;
  } catch (error) {
    console.warn("Failed to read awaiting location state from KV:", error);
    return false;
  }
}

export async function clearAwaitingLocation(
  env: Env,
  chatId: number | string,
): Promise<void> {
  await env.CHAT_HISTORY.delete(getAwaitingLocationKey(chatId));
}

/**
 * Resolves a free-text place name to coordinates through the
 * Open-Meteo geocoding API. Returns null when nothing matches.
 */
export async function resolveLocationFromPlaceName(
  query: string,
): Promise<ActiveLocation | null> {
  const placeName = query.trim();
  if (!placeName) {
    return null;
  }

  const url = `${OPEN_METEO_GEOCODING_URL}?name=${encodeURIComponent(placeName)}&count=1&language=en&format=json`;
  let response: Response;
  try {
    response = await fetchWithTimeout(url);
  } catch (error) {
    console.error("Open-Meteo geocoding request failed:", error);
    return null;
  }

  if (!response.ok) {
    console.error(
      `Open-Meteo geocoding failed (${response.status}): ${(await response.text().catch(() => "")).slice(0, 200)}`,
    );
    return null;
  }

  const data = (await response.json()) as OpenMeteoGeocodingResponse;
  const result = data.results?.[0];
  if (!result || !isFiniteNumber(result.latitude) || !isFiniteNumber(result.longitude)) {
    return null;
  }

  const nameParts: string[] = [];
  const pushPart = (part?: string): void => {
    const trimmed = part?.trim().replace(/\s+/g, " ");
    if (trimmed && !nameParts.includes(trimmed)) {
      nameParts.push(trimmed);
    }
  };
  pushPart(result.name);
  pushPart(result.admin1);
  pushPart(result.country);

  return {
    name:
      nameParts.join(", ") ||
      `Location (${result.latitude.toFixed(4)}, ${result.longitude.toFixed(4)})`,
    latitude: result.latitude,
    longitude: result.longitude,
  };
}

/**
 * Creates a display location for coordinates shared from a GPS pin,
 * which carries no place name of its own.
 */
export function createLocationFromCoordinates(
  latitude: number,
  longitude: number,
): ActiveLocation {
  return {
    name: `Location (${latitude.toFixed(4)}, ${longitude.toFixed(4)})`,
    latitude,
    longitude,
  };
}

/**
 * Reverse-geocodes a GPS coordinate to a readable place label. If the lookup
 * fails or returns no useful address, retain the coordinate-based label.
 */
export async function resolveLocationFromCoordinates(
  latitude: number,
  longitude: number,
): Promise<ActiveLocation> {
  const fallback = createLocationFromCoordinates(latitude, longitude);
  if (
    !isFiniteNumber(latitude) ||
    !isFiniteNumber(longitude) ||
    latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180
  ) {
    return fallback;
  }

  const url = `${REVERSE_GEOCODING_URL}?format=jsonv2&lat=${latitude}&lon=${longitude}&zoom=16&addressdetails=1`;
  try {
    const response = await fetchWithTimeout(url);
    if (!response.ok) {
      console.warn(`Reverse geocoding failed (${response.status}).`);
      return fallback;
    }

    const data = (await response.json()) as ReverseGeocodingResponse;
    const address = data.address;
    const locality =
      address?.neighbourhood ??
      address?.suburb ??
      address?.city_district ??
      address?.city ??
      address?.town ??
      address?.village ??
      address?.municipality ??
      address?.county ??
      data.name;
    const nameParts = [locality, address?.state, address?.country]
      .map((part) => part?.trim().replace(/\s+/g, " "))
      .filter((part): part is string => Boolean(part));

    if (nameParts.length > 0) {
      return { ...fallback, name: [...new Set(nameParts)].join(", ") };
    }

    if (data.display_name?.trim()) {
      return { ...fallback, name: data.display_name.trim() };
    }
  } catch (error) {
    console.warn("Reverse geocoding request failed; keeping coordinates:", error);
  }

  return fallback;
}

async function fetchForecast(location: ActiveLocation): Promise<OpenMeteoForecastResponse> {
  const url = `${OPEN_METEO_FORECAST_URL}?latitude=${location.latitude}&longitude=${location.longitude}&daily=weather_code,temperature_2m_max,temperature_2m_min,apparent_temperature_max,precipitation_probability_max,uv_index_max&hourly=precipitation_probability&current=temperature_2m,relative_humidity_2m,apparent_temperature,rain,showers,precipitation,weather_code&models=best_match&timezone=auto&forecast_days=7`;
  const response = await fetchWithTimeout(url);
  if (!response.ok) {
    throw new Error(
      `Open-Meteo forecast failed (${response.status}): ${(await response.text().catch(() => "")).slice(0, 200)}`,
    );
  }
  return (await response.json()) as OpenMeteoForecastResponse;
}

function isRainWeatherCode(code: number | null): boolean {
  return (
    code !== null &&
    [51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 80, 81, 82, 95, 96, 99].includes(code)
  );
}

function weatherEmojiForCode(code: number | null): string {
  switch (code) {
    case 0:
      return "☀️";
    case 1:
      return "🌤️";
    case 2:
      return "⛅";
    case 3:
      return "☁️";
    case 45:
    case 48:
      return "🌫️";
    case 51:
    case 53:
    case 55:
    case 56:
    case 57:
      return "🌦️";
    case 61:
    case 63:
    case 65:
    case 66:
    case 67:
    case 80:
    case 81:
    case 82:
      return "🌧️";
    case 71:
    case 73:
    case 75:
    case 77:
    case 85:
    case 86:
      return "❄️";
    case 95:
    case 96:
    case 99:
      return "⛈️";
    default:
      return "🌤️";
  }
}

function describeWeatherCode(code: number | null): string {
  switch (code) {
    case 0:
      return "clear";
    case 1:
      return "mainly clear";
    case 2:
      return "partly cloudy";
    case 3:
      return "overcast";
    case 45:
    case 48:
      return "foggy";
    case 51:
    case 56:
      return "lightly drizzling";
    case 53:
      return "drizzling";
    case 55:
    case 57:
      return "heavily drizzling";
    case 61:
    case 80:
      return "lightly raining";
    case 63:
    case 81:
      return "raining";
    case 65:
    case 82:
      return "heavily raining";
    case 66:
    case 67:
      return "raining and freezing";
    case 71:
    case 85:
      return "lightly snowing";
    case 73:
      return "snowing";
    case 75:
    case 86:
      return "heavily snowing";
    case 77:
      return "snowing";
    case 95:
      return "stormy with thunderstorms";
    case 96:
    case 99:
      return "stormy with hail";
    default:
      return "unsettled";
  }
}

function getPrecipitationWindows(
  dailyDate: string | undefined,
  dayIndex: number,
  forecast: OpenMeteoForecastResponse,
): string[] {
  const times = forecast.hourly?.time ?? [];
  const probabilities = forecast.hourly?.precipitation_probability ?? [];
  const windows: string[] = [];

  for (let index = 0; index < times.length; index += 1) {
    const time = times[index];
    const probability = probabilities[index];
    if (!time || !isFiniteNumber(probability) || probability < 50) {
      continue;
    }

    const isTargetDay = dailyDate
      ? time.startsWith(dailyDate)
      : index >= dayIndex * 24 && index < (dayIndex + 1) * 24;
    if (!isTargetDay) {
      continue;
    }

    const hour = Number(time.slice(11, 13));
    if (!Number.isFinite(hour)) {
      continue;
    }

    const label = hour < 12 ? "morning" : hour < 18 ? "afternoon" : "evening";
    if (!windows.includes(label)) {
      windows.push(label);
    }
  }

  return windows;
}

function formatWindowPhrase(windows: string[]): string {
  if (windows.length === 0) {
    return "";
  }
  if (windows.length === 1) {
    return ` in the ${windows[0]}`;
  }
  if (windows.length === 2) {
    return ` in the ${windows[0]} and ${windows[1]}`;
  }
  return ` in the ${windows[0]}, ${windows[1]} and ${windows[2]}`;
}

function formatTemperature(value: number | null | undefined): string | null {
  return isFiniteNumber(value) ? `${Math.round(value)}°C` : null;
}

function chooseWeatherPhrase(options: string[]): string {
  const randomIndex = Math.floor(Math.random() * options.length);
  return options[randomIndex] ?? options[0] ?? "";
}

function formatUvIndex(value: number): string {
  return `${Number(value.toFixed(1))}`;
}

/**
 * Builds one concise preparation sentence from an Open-Meteo forecast.
 * Day index 0 describes today; day index 1 describes tomorrow.
 */
export function buildWeatherReport(
  location: ActiveLocation,
  dayIndex: number,
  forecast: OpenMeteoForecastResponse,
): string {
  const daily = forecast.daily ?? {};
  const weatherCode = daily.weather_code?.[dayIndex] ?? null;
  const temperatureMax = daily.temperature_2m_max?.[dayIndex] ?? null;
  const temperatureMin = daily.temperature_2m_min?.[dayIndex] ?? null;
  const precipitationProbabilityMax =
    daily.precipitation_probability_max?.[dayIndex] ?? null;
  const uvIndexMax = daily.uv_index_max?.[dayIndex] ?? null;

  const areaName = location.name.trim().replace(/\s+/g, " ");
  const dayLabel = dayIndex === 1 ? "tomorrow" : "today";
  const likelyRaining =
    isFiniteNumber(precipitationProbabilityMax) &&
    precipitationProbabilityMax >= 40;
  const isHotOrHighUv =
    (isFiniteNumber(uvIndexMax) && uvIndexMax >= 8) ||
    (isFiniteNumber(temperatureMax) && temperatureMax >= 33);
  const conditionPhrase =
    likelyRaining && !isRainWeatherCode(weatherCode)
      ? "rain is likely"
      : describeWeatherCode(weatherCode);
  const forecastEmoji =
    likelyRaining && !isRainWeatherCode(weatherCode)
      ? "🌧️"
      : weatherEmojiForCode(weatherCode);
  const windows = likelyRaining
    ? getPrecipitationWindows(daily.time?.[dayIndex], dayIndex, forecast)
    : [];
  const windowPhrase = formatWindowPhrase(windows);
  const minText = formatTemperature(temperatureMin);
  const maxText = formatTemperature(temperatureMax);

  const preparationTip = likelyRaining
    ? chooseWeatherPhrase([
      "I'd bring an umbrella",
      "Keep an umbrella handy",
      "An umbrella would be a good idea",
    ])
    : isHotOrHighUv
      ? chooseWeatherPhrase([
        "Bring sunscreen and keep some water with you",
        "Sunscreen and plenty of water will come in handy",
        "Stay hydrated and protect yourself from the sun",
      ])
      : chooseWeatherPhrase([
        "Light, comfortable clothes should be just right",
        "You should be comfortable in light clothing",
        "No special gear needed; go with something light and comfortable",
      ]);

  const forecastLead = chooseWeatherPhrase([
    `${dayLabel} around ${areaName} looks ${conditionPhrase}`,
    `The ${dayLabel} forecast for ${areaName} is ${conditionPhrase}`,
    `Around ${areaName}, expect ${conditionPhrase} ${dayLabel}`,
  ]);

  let report = `${forecastEmoji} ${preparationTip} for ${areaName}. ${forecastLead}${windowPhrase}`;
  if (minText && maxText) {
    report += `, with lows near ${minText} and highs around ${maxText}`;
  } else if (maxText) {
    report += `, with highs around ${maxText}`;
  } else if (minText) {
    report += `, with lows near ${minText}`;
  }

  if (!likelyRaining && isFiniteNumber(uvIndexMax) && uvIndexMax >= 8) {
    report += `; the UV index could reach ${formatUvIndex(uvIndexMax)}`;
  }
  report += ".";

  if (dayIndex === 0) {
    const currentTemperature = formatTemperature(forecast.current?.temperature_2m);
    const apparentTemperature = formatTemperature(
      forecast.current?.apparent_temperature,
    );
    if (currentTemperature) {
      const currentEmoji = weatherEmojiForCode(forecast.current?.weather_code ?? null);
      report += apparentTemperature
        ? ` ${currentEmoji} ${chooseWeatherPhrase([
          `It's ${currentTemperature} now and feels like ${apparentTemperature}`,
          `Right now it's ${currentTemperature}, though it feels closer to ${apparentTemperature}`,
          `Currently ${currentTemperature}, with a feels-like temperature of ${apparentTemperature}`,
        ])}.`
        : ` ${currentEmoji} ${chooseWeatherPhrase([
          `It's ${currentTemperature} right now`,
          `Currently it's ${currentTemperature}`,
        ])}.`;
    }
  }

  return report;
}

/**
 * Fetches the Open-Meteo forecast for a location and builds the
 * preparation report for the requested forecast day.
 */
export async function getWeatherReport(
  location: ActiveLocation,
  dayIndex: 0 | 1 = 0,
): Promise<string> {
  const forecast = await fetchForecast(location);
  return buildWeatherReport(location, dayIndex, forecast);
}

/**
 * Fetches the weather report for a chat's active location override,
 * falling back to the default location when no override is stored.
 */
export async function getWeatherReportForChat(
  env: Env,
  chatId: number | string,
  dayIndex: 0 | 1 = 0,
): Promise<string> {
  const location = await getActiveLocation(env, chatId);
  return getWeatherReport(location, dayIndex);
}

/**
 * Lets the conversational LLM answer natural-language weather questions
 * (e.g. "what's the weather tomorrow?") using the active location or an
 * explicitly named place.
 */
export const weatherTools: ToolRegistry = {
  get_weather_forecast: {
    definition: {
      type: "function",
      function: {
        name: "get_weather_forecast",
        description:
          "Get the live Open-Meteo weather and preparation forecast for the user's saved location, for today or tomorrow. Use this for natural-language weather questions such as \"what's the weather tomorrow?\" or \"will it rain today?\".",
        parameters: {
          type: "object",
          properties: {
            day: {
              type: "string",
              enum: ["today", "tomorrow"],
              default: "today",
              description: "Which day to forecast. Defaults to 'today'.",
            },
            place: {
              type: "string",
              description:
                "Optional city or area name to check instead of the user's saved location (e.g. 'Bandung').",
            },
          },
        },
      },
    },
    execute: async (args, env, context) => {
      const dayIndex: 0 | 1 =
        typeof args.day === "string" &&
        args.day.trim().toLowerCase() === "tomorrow"
          ? 1
          : 0;

      let location: ActiveLocation;
      if (typeof args.place === "string" && args.place.trim()) {
        const resolved = await resolveLocationFromPlaceName(args.place);
        if (!resolved) {
          return JSON.stringify({
            error: `I couldn't find a place named "${args.place.trim()}".`,
          });
        }
        location = resolved;
      } else {
        location = await getActiveLocation(env, context.chatId);
      }

      const report = await getWeatherReport(location, dayIndex);
      return JSON.stringify({
        day: dayIndex === 1 ? "tomorrow" : "today",
        location: location.name,
        report,
      });
    },
  },
};
