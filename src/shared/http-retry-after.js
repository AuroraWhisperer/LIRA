'use strict';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function utcMillis(day, month, year, time) {
  const monthNumber = String(MONTHS.indexOf(month) + 1).padStart(2, '0');
  const date = `${String(year).padStart(4, '0')}-${monthNumber}-${day}`;
  if (time === '23:59:60') return Date.parse(`${date}T23:59:59Z`) + 1000;
  return Date.parse(`${date}T${time}Z`);
}

function httpDateMillis(value, now) {
  // Normalize the two obsolete HTTP-date formats to the GMT wire representation.
  const oldDate = /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-([A-Z][a-z]{2})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/.exec(value);
  if (oldDate) {
    const [, weekday, day, month, shortYear, time] = oldDate;
    const limit = new Date(now);
    limit.setUTCFullYear(limit.getUTCFullYear() + 50);
    let year = Math.floor(limit.getUTCFullYear() / 100) * 100 + Number(shortYear);
    if (utcMillis(day, month, year, time) > limit.getTime()) year -= 100;
    value = `${weekday.slice(0, 3)}, ${day} ${month} ${String(year).padStart(4, '0')} ${time} GMT`;
  } else {
    const asctime = /^([A-Z][a-z]{2}) ([A-Z][a-z]{2}) ( \d|\d{2}) (\d{2}:\d{2}:\d{2}) (\d{4})$/.exec(value);
    if (asctime) {
      const [, weekday, month, day, time, year] = asctime;
      value = `${weekday}, ${day.replace(' ', '0')} ${month} ${year} ${time} GMT`;
    }
  }
  const fields = /^[A-Z][a-z]{2}, (\d{2}) ([A-Z][a-z]{2}) (\d{4}) (\d{2}:\d{2}:\d{2}) GMT$/.exec(value);
  if (!fields) return NaN;
  const [, day, month, year, time] = fields;
  const leapSecond = time === '23:59:60';
  const canonical = leapSecond ? value.replace(time, '23:59:59') : value;
  const millis = utcMillis(day, month, year, time);
  // Reject incorrect weekdays and impossible dates that Date.parse would roll forward.
  return new Date(leapSecond ? millis - 1000 : millis).toUTCString() === canonical ? millis : NaN;
}

function readRetryAfter(response, now) {
  const value = String(response.headers?.get?.('retry-after') || '').trim();
  if (!value) return undefined;
  const delay = /^\d+$/.test(value)
    ? Number(value) * 1000
    : Math.max(0, httpDateMillis(value, now) - now);
  return Number.isSafeInteger(delay) && delay >= 0 ? delay : undefined;
}

module.exports = { readRetryAfter };
