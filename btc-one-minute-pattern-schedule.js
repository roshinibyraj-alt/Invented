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
  const weekday = parts.weekday;
  const hour = Number(parts.hour);
  const minute = Number(parts.minute);
  const afterMondayOpen = weekday !== 'Mon' || hour >= 10;
  const beforeFridayClose = weekday !== 'Fri' || hour < 15;
  const weekdayMode = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(weekday)
    && afterMondayOpen && beforeFridayClose;

  return {
    mode: weekdayMode ? 'WEEKDAY_PATTERN' : 'WEEKEND_TAKER',
    label: weekdayMode ? 'Weekday pattern' : 'Weekend immediate buys',
    timeZone: TIME_ZONE,
    localWeekday: weekday,
    localTime: `${parts.hour}:${parts.minute}`,
    windowStart: timestamp,
  };
}

module.exports = { TIME_ZONE, tradingModeForWindow };
