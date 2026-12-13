'use strict';

const TIME_ZONE = 'Australia/Brisbane';
const weekdayFormatter = new Intl.DateTimeFormat('en-AU', {
  timeZone: TIME_ZONE,
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function tradingModeForWindow(windowStart) {
  const timestamp = Number(windowStart);
  if (!Number.isFinite(timestamp)) throw new Error('A valid 5-minute window start is required.');
  const parts = Object.fromEntries(
    weekdayFormatter.formatToParts(new Date(timestamp)).map(part => [part.type, part.value]),
  );
  return {
    mode: 'WEEKDAY_PATTERN',
    label: 'Pattern rules · every day',
    timeZone: TIME_ZONE,
    localWeekday: parts.weekday,
    localTime: `${parts.hour}:${parts.minute}`,
    windowStart: timestamp,
  };
}

module.exports = { TIME_ZONE, tradingModeForWindow };
