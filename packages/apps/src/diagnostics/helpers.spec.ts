import { entraErrorCodeOf } from './helpers';

describe('entraErrorCodeOf', () => {
  it('reads the code from the message', () => {
    expect(entraErrorCodeOf(new Error('AADSTS700016: Application not found in the directory.'))).toBe('AADSTS700016');
  });

  it('reads the code from a cause when the message has none', () => {
    const error = new Error('token request failed', { cause: new Error('AADSTS7000215: Invalid client secret provided.') });

    expect(entraErrorCodeOf(error)).toBe('AADSTS7000215');
  });

  it('reads the code from a value that isn\'t an Error', () => {
    expect(entraErrorCodeOf('AADSTS50034: The user account doesn\'t exist.')).toBe('AADSTS50034');
  });

  it.each([
    ['an error with no code', new Error('no code here')],
    ['a value with no code that isn\'t an Error', 'no code here'],
    ['a code inside a longer word', new Error('XAADSTS700016')],
    ['nothing', undefined],
  ])('is undefined for %s', (_, error) => {
    expect(entraErrorCodeOf(error)).toBeUndefined();
  });
});
