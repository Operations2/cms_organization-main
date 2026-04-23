const CryptoJS = require('crypto-js');

function decryptData(encrypted, key) {
    const bytes = CryptoJS.AES.decrypt(encrypted, key);
    return JSON.parse(bytes.toString(CryptoJS.enc.Utf8));
}

module.exports = { decryptData };
