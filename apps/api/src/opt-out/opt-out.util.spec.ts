import {
  isCarrierStart,
  isCarrierStop,
  isOptOutReply,
  mergeOptOutSource,
  startUndoes,
} from './opt-out.util';

describe('isOptOutReply', () => {
  it.each([
    'STOP',
    'stop',
    'Stop.',
    'STOP!!!',
    'Stop please',
    'please stop',
    'STOP STOP',
    'Unsubscribe',
    'cancel',
    'end',
    'quit',
    'opt out',
    'Remove',
    'Please stop texting me',
    'stop texting me!!',
    'Stop calling me',
    'Remove me from your list',
    'Take me off your list please',
    "Don’t text me again",
    'do not contact me',
    'Lose my number',
    'Leave me alone',
    'No more texts',
    'I want to opt out',
  ])('treats %p as an opt-out', (body) => {
    expect(isOptOutReply(body)).toBe(true);
  });

  it.each([
    'Yes I got your letter',
    'Stop by anytime after 5',
    'I will call you at the end of the month',
    'Is this about the house on End Street?',
    'Who is this?',
    'Can you text me tomorrow',
    'Wrong number',
    'I cancelled the listing last year, why?',
    '',
  ])('leaves %p alone', (body) => {
    expect(isOptOutReply(body)).toBe(false);
  });
});

describe('carrier keywords', () => {
  it('match only the whole message, the way Twilio does', () => {
    expect(isCarrierStop('STOP')).toBe(true);
    expect(isCarrierStop(' stop. ')).toBe(true);
    expect(isCarrierStop('STOPALL')).toBe(true);
    expect(isCarrierStop('Stop texting me')).toBe(false);
    expect(isCarrierStart('START')).toBe(true);
    expect(isCarrierStart('unstop')).toBe(true);
    expect(isCarrierStart('start over')).toBe(false);
  });
});

describe('mergeOptOutSource', () => {
  it('never lets a text overwrite a stronger source, so START cannot undo it', () => {
    expect(mergeOptOutSource('team', 'text')).toBe('team');
    expect(mergeOptOutSource('email', 'text')).toBe('email');
    expect(mergeOptOutSource('call', 'text')).toBe('call');
  });

  it('lets anything else replace a text', () => {
    expect(mergeOptOutSource('text', 'team')).toBe('team');
    expect(mergeOptOutSource(null, 'text')).toBe('text');
    expect(mergeOptOutSource(undefined, 'email')).toBe('email');
  });

  it('START undoes only a text opt-out', () => {
    expect(startUndoes('text')).toBe(true);
    for (const s of ['team', 'email', 'call', null, undefined]) expect(startUndoes(s)).toBe(false);
  });
});
