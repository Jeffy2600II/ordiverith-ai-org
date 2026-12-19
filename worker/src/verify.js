import{hexToUint8 as o}from"./util.js";async function f(e,t,n,a){if(!e||!t||!n)return!1;try{const r=await crypto.subtle.importKey("raw",o(e),{name:"Ed25519"},!1,["verify"]),i=new TextEncoder().encode(n+a);return await crypto.subtle.verify("Ed25519",r,o(t),i)}catch(r){return console.error("signature verify failed:",r),!1}}export{f as verifyDiscordSignature};

