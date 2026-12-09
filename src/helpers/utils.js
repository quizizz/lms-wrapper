/// <reference path='./utils.d.ts' />
const moment = require('moment');
const _ = require('lodash');

/**
 * Replacement for is_js `is.url`: true for absolute http(s) URLs.
 * Uses the WHATWG URL parser instead of is_js's backtracking regex (ReDoS).
 */
exports.isUrl = (value) => {
  if (typeof value !== 'string' || value === '') {
    return false;
  }
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch (e) {
    return false;
  }
};

exports.addSeconds = (time, seconds) => {
  return moment(time).add(Number(seconds), 'seconds').valueOf();
};

exports.addWeeks = (date, week = 1) => {
  return moment(date.valueOf()).add(week, 'weeks').valueOf();
};

exports.paginatedCollect = async (lms, requestConfig, stringifyValues) => {
  const results = [];
  let page = 1;
  while (true) {
    let result = await lms.makeRequest({
      query: { page, ...requestConfig.query },
      ...requestConfig,
    });
    if (!result || _.isEmpty(result) || (result.data && _.isEmpty(result.data))) {
      break;
    }
    page++;
    if (stringifyValues) {
      result = stringifyValues(result);
    }
    if (Array.isArray(result.data)) {
      results.push(...result.data);
    } else {
      results.push(result);
    }
  }
  return results;
}
