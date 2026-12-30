// Aggregate functions of ClickHouse 26.8, from system.functions WHERE is_aggregate = 1. Internal
// functions and those that only work as window functions are left out. Names are listed in full
// because scalar functions share their prefixes: minus, min2, countSubstrings, uniqThetaUnion.
const AGGREGATE_FUNCTIONS = [
  'count', 'sum', 'avg', 'min', 'max', 'any', 'any_value', 'anyHeavy', 'anyLast', 'first_value', 'last_value',
  'any_respect_nulls', 'any_value_respect_nulls', 'anyLast_respect_nulls', 'first_value_respect_nulls',
  'last_value_respect_nulls', 'anyRespectNulls', 'anyValueRespectNulls', 'anyLastRespectNulls',
  'firstValueRespectNulls', 'lastValueRespectNulls', 'singleValueOrNull',
  'argMin', 'argMax', 'argAndMin', 'argAndMax', 'min_by', 'max_by', 'avgWeighted',
  'sumCount', 'sumKahan', 'sumWithOverflow', 'sumMappedArrays', 'minMappedArrays', 'maxMappedArrays',
  'sumMapFiltered', 'sumMapFilteredWithOverflow', 'sumMapWithOverflow',
  'deltaSum', 'deltaSumTimestamp', 'exponentialMovingAverage', 'boundingRatio',
  'intervalLengthSum', 'maxIntersections', 'maxIntersectionsPosition',
  'uniq', 'uniqCombined', 'uniqCombined64', 'uniqExact', 'uniqHLL12', 'uniqTheta', 'uniqUpTo',
  '(?:quantiles?|median)(?:BFloat16|BFloat16Weighted|DD|Deterministic|Exact|ExactHigh|ExactLow|ExactExclusive|ExactInclusive|ExactWeighted|ExactWeightedInterpolated|GK|InterpolatedWeighted|PrometheusHistogram|TDigest|TDigestWeighted|Timing|TimingWeighted)?',
  'groupArray', 'groupArrayInsertAt', 'groupArrayIntersect', 'groupArrayLast', 'groupArrayMovingAvg',
  'groupArrayMovingSum', 'groupArraySample', 'groupArraySorted', 'groupUniqArray', 'groupConcat', 'groupFormat',
  'groupBitAnd', 'groupBitOr', 'groupBitXor', 'groupBitmap', 'groupBitmapAnd', 'groupBitmapOr', 'groupBitmapXor',
  'groupNumericIndexedVector', 'array_agg', 'array_concat_agg', 'group_concat', 'string_agg', 'BIT_AND', 'BIT_OR', 'BIT_XOR',
  'topK', 'topKWeighted', 'approx_top_count', 'approx_top_k', 'approx_top_sum',
  'STD', 'STDDEV', 'STDDEV_POP', 'STDDEV_SAMP', 'VAR_POP', 'VAR_SAMP', 'COVAR_POP', 'COVAR_SAMP',
  'stddevPop', 'stddevPopStable', 'stddevSamp', 'stddevSampStable', 'varPop', 'varPopStable', 'varSamp', 'varSampStable',
  'covarPop', 'covarPopMatrix', 'covarPopStable', 'covarSamp', 'covarSampMatrix', 'covarSampStable',
  'corr', 'corrMatrix', 'corrStable', 'rankCorr', 'kurtPop', 'kurtSamp', 'skewPop', 'skewSamp', 'entropy', 'gini',
  'analysisOfVariance', 'anova', 'categoricalInformationValue', 'contingency', 'cramersV', 'cramersVBiasCorrected', 'theilsU',
  'kolmogorovSmirnovTest', 'mannWhitneyUTest', 'meanZTest', 'studentTTest', 'studentTTestOneSample', 'welchTTest',
  'simpleLinearRegression', 'stochasticLinearRegression', 'stochasticLogisticRegression',
  'retention', 'sequenceCount', 'sequenceMatch', 'sequenceMatchEvents', 'sequenceNextNode', 'windowFunnel',
  'histogram', 'sparkbar', 'flameGraph', 'largestTriangleThreeBuckets', 'lttb', 'estimateCompressionRatio',
  'distinctDynamicTypes', 'distinctJSONPaths', 'distinctJSONPathsAndTypes', 'mergedJSONPatch', 'MVTEncode', 'ST_AsMVT',
  'timeSeriesGroupArray', 'timeSeriesLastTwoSamples', 'timeSeriesResampleToGridWithStaleness',
  'timeSeries(?:Changes|Delta|Deriv|Increase|InstantDelta|InstantRate|Last|PredictLinear|Rate|Resets)ToGrid',
  'timeSeries(?:BottomK|LimitK|TopK)Masks',
];

const AGGREGATE_COMBINATORS = [
  'If', 'Array', 'Map', 'Tuple', 'Distinct', 'OrDefault', 'OrNull', 'State', 'SimpleState', 'Merge', 'ForEach',
  'Resample', 'ArgMin', 'ArgMax',
];

const AGGREGATE_CALL_PATTERN = new RegExp(
  String.raw`\b(?:${AGGREGATE_FUNCTIONS.join('|')})(?:${AGGREGATE_COMBINATORS.join('|')})*\s*\(`,
  'i',
);

export function hasAggregateCall(sql: string): boolean {
  return AGGREGATE_CALL_PATTERN.test(sql);
}
