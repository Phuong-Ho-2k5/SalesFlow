/** Validate the user's original destination before loading or sending any credential. */
export function validateM5Target(baseUrl,environment='local'){
 const url=new URL(baseUrl),loopback=['127.0.0.1','localhost','[::1]'].includes(url.hostname);
 if(url.username||url.password||url.search||url.hash||!['','/'].includes(url.pathname))throw new Error('Use a root URL without credentials, path, query or fragment.');
 if(environment==='local'&&url.protocol==='http:'&&loopback)return{origin:url.origin,environment,local:true};
 if(environment==='staging'&&url.protocol==='https:'&&!loopback)return{origin:url.origin,environment,local:false};
 throw new Error('Use HTTP loopback for local or explicit non-loopback HTTPS for staging.');
}
