// The passwords attackers try first, from public lists of the most common
// ones. NIST SP 800-63B asks for exactly this check and advises against
// "one capital, one digit, one symbol" rules: those only turn "password"
// into "Password1!". Lowercase, and only entries of 8 or more characters,
// because shorter passwords are refused by length anyway.
const COMMON_PASSWORDS = new Set(
  `
  12345678 123456789 1234567890 12345678910 123123123 1234512345 987654321 9876543210 87654321
  11111111 111111111 1111111111 00000000 000000000 0000000000 22222222 55555555 66666666 77777777
  88888888 99999999 11223344 1122334455 12341234 12344321 123454321 147258369 159357159 789456123
  12345678a 123456789a a12345678 a123456789 1234abcd abcd1234 abc12345 abcd12345 abcdefgh aaaaaaaa
  1q2w3e4r 1q2w3e4r5t 1qaz2wsx 1qazxsw2 q1w2e3r4 q1w2e3r4t5 zaq12wsx qwer1234 qwerty12 qwerty123
  qwerty1234 qwerty12345 qwertyui qwertyuiop asdfghjk asdfghjkl asdf1234 zxcvbnm1 zxcvbnm123
  password password1 password12 password123 password1234 password! password1! password123! passw0rd
  p@ssword p@ssw0rd p@ssword1 p@ssw0rd1 passw0rd1 mypassword newpassword passwort changeme changeme123
  letmein1 letmein123 welcome1 welcome12 welcome123 welcome1! iloveyou iloveyou1 iloveyou2 ihateyou
  administrator admin123 admin1234 admin12345 adminadmin root1234 test1234 testtest guest123 user1234
  sunshine sunshine1 princess princess1 football football1 baseball baseball1 basketball superman
  superman1 batman123 pokemon1 starwars starwars1 michelle jennifer jonathan charlie1 jordan23
  michael1 trustno1 whatever computer internet samsung1 liverpool liverpool1 chelsea1 arsenal1
  butterfly chocolate dragon123 monkey123 shadow123 master123 secret123 hello123 hellohello
  loveyou1 lovelove babygirl babygirl1 midnight mercedes corvette maverick danielle
  `
    .trim()
    .split(/\s+/),
);

// Ignores case: "PassWord123" is on every attacker's list too.
export function isCommonPassword(password: string): boolean {
  return COMMON_PASSWORDS.has(password.toLowerCase());
}
