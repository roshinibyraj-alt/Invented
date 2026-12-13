'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { TIME_ZONE, tradingModeForWindow } = require('../btc-one-minute-pattern-schedule');

test('the weekday candle-color strategy runs throughout the week', () => {
  const mondayOpen = tradingModeForWindow(Date.parse('2027-01-18T00:00:00Z'));
  const fridayLastWindow = tradingModeForWindow(Date.parse('2027-01-15T04:55:00Z'));
  const mondayBeforeOpen = tradingModeForWindow(Date.parse('2027-01-17T23:55:00Z'));
  const fridayAfterClose = tradingModeForWindow(Date.parse('2027-01-15T05:00:00Z'));
  const saturday = tradingModeForWindow(Date.parse('2027-01-16T00:00:00Z'));
  const sunday = tradingModeForWindow(Date.parse('2027-01-17T00:00:00Z'));
  assert.equal(mondayOpen.mode, 'WEEKDAY_PATTERN');
  assert.equal(mondayOpen.label, 'Pattern rules · every day');
  assert.equal(mondayBeforeOpen.mode, 'WEEKDAY_PATTERN');
  assert.equal(fridayLastWindow.mode, 'WEEKDAY_PATTERN');
  assert.equal(fridayAfterClose.mode, 'WEEKDAY_PATTERN');
  assert.equal(saturday.mode, 'WEEKDAY_PATTERN');
  assert.equal(sunday.mode, 'WEEKDAY_PATTERN');
  assert.equal(TIME_ZONE, 'Australia/Brisbane');
});
