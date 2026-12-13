'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { TIME_ZONE, tradingModeForWindow } = require('../btc-one-minute-pattern-schedule');

test('weekday mode opens Monday at 10:00 Brisbane time and remains active through Friday 14:55', () => {
  const mondayOpen = tradingModeForWindow(Date.parse('2027-01-18T00:00:00Z'));
  const fridayLastWindow = tradingModeForWindow(Date.parse('2027-01-15T04:55:00Z'));
  assert.equal(mondayOpen.mode, 'WEEKDAY_PATTERN');
  assert.equal(mondayOpen.localTime, '10:00');
  assert.equal(fridayLastWindow.mode, 'WEEKDAY_PATTERN');
  assert.equal(fridayLastWindow.localTime, '14:55');
  assert.equal(TIME_ZONE, 'Australia/Brisbane');
});

test('weekend mode covers the schedule boundaries and all out-of-hours windows', () => {
  const mondayBeforeOpen = tradingModeForWindow(Date.parse('2027-01-17T23:55:00Z'));
  const fridayClose = tradingModeForWindow(Date.parse('2027-01-15T05:00:00Z'));
  const saturday = tradingModeForWindow(Date.parse('2027-01-16T00:00:00Z'));
  assert.equal(mondayBeforeOpen.mode, 'WEEKEND_TAKER');
  assert.equal(fridayClose.mode, 'WEEKEND_TAKER');
  assert.equal(saturday.mode, 'WEEKEND_TAKER');
});
