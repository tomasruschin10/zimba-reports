const UA="Zimba Reportes (tomas@zimba.com.ar)";
const stores=[["chillout","5451862",process.env.TIENDANUBE_TOKEN_CHILLOUT],["bacan","2666512",process.env.TIENDANUBE_TOKEN_BACAN]];
const out={};
for(const [s,id,tok] of stores){
  const g=async p=>{const r=await fetch(`https://api.tiendanube.com/v1/${id}/${p}`,{headers:{Authentication:`bearer ${tok}`,"User-Agent":UA}});return {status:r.status,body:(await r.text()).slice(0,6000)};};
  out[s]={scripts:await g("scripts?per_page=100"),store:await g("store?fields=name,plan_name,features"),webhooks:await g("webhooks")};
}
process.stdout.write(JSON.stringify(out));
