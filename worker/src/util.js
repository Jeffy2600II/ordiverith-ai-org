function e(n){if(/^[0-9a-fA-F]+$/.test(n)===!1||n.length%2!==0)throw new Error("invalid hex string");const t=new Uint8Array(n.length/2);for(let r=0;r<t.length;r++)t[r]=parseInt(n.slice(r*2,r*2+2),16);return t}function i(n,t=1900){return n.length>t?n.slice(0,t-1)+"…":n}export{e as hexToUint8,i as trim};

