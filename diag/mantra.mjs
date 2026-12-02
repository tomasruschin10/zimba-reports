const c={dt:process.env.GOOGLE_ADS_DEVELOPER_TOKEN,id:process.env.GOOGLE_ADS_CLIENT_ID,s:process.env.GOOGLE_ADS_CLIENT_SECRET,r:process.env.GOOGLE_ADS_REFRESH_TOKEN,l:(process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID||"").replace(/-/g,"")};
const at=(await (await fetch("https://oauth2.googleapis.com/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({client_id:c.id,client_secret:c.s,refresh_token:c.r,grant_type:"refresh_token"})})).json()).access_token;
const H={Authorization:`Bearer ${at}`,"developer-token":c.dt,"login-customer-id":c.l,"Content-Type":"application/json"};
const id="6001698719";
const q=async query=>{const r=await fetch(`https://googleads.googleapis.com/v24/customers/${id}/googleAds:searchStream`,{method:"POST",headers:H,body:JSON.stringify({query})});const b=await r.json();if(!r.ok)return{error:JSON.stringify(b).slice(0,600)};return (Array.isArray(b)?b:[b]).flatMap(x=>x.results||[]);};
const out={};
// 1) presupuestos de vuelta
const r1=await fetch(`https://googleads.googleapis.com/v24/customers/${id}/campaignBudgets:mutate`,{method:"POST",headers:H,body:JSON.stringify({operations:[
 {update:{resourceName:"customers/6001698719/campaignBudgets/13225239491",amountMicros:"10600000000"},updateMask:"amount_micros"},
 {update:{resourceName:"customers/6001698719/campaignBudgets/14946760493",amountMicros:"6300000000"},updateMask:"amount_micros"}]})});
out.budgets={status:r1.status,body:await r1.json()};
// 2) pausar grupos de recursos de Black Friday / Cyber
const ags=await q("SELECT campaign.name, asset_group.resource_name, asset_group.name, asset_group.status FROM asset_group WHERE asset_group.status = 'ENABLED'");
out.agsAll=ags;
const bf=Array.isArray(ags)?ags.filter(x=>/black|cyber|bf\b/i.test(x.assetGroup.name)):[];
if(bf.length){const r2=await fetch(`https://googleads.googleapis.com/v24/customers/${id}/assetGroups:mutate`,{method:"POST",headers:H,body:JSON.stringify({operations:bf.map(x=>({update:{resourceName:x.assetGroup.resourceName,status:"PAUSED"},updateMask:"status"}))})});out.pause={status:r2.status,body:await r2.json()};}
// 3) otros anuncios/recursos que mencionen BF/Cyber (solo leer)
out.rsa=await q("SELECT campaign.name, ad_group.name, ad_group_ad.resource_name, ad_group_ad.ad.responsive_search_ad.headlines, ad_group_ad.ad.responsive_search_ad.descriptions FROM ad_group_ad WHERE ad_group_ad.status='ENABLED' AND campaign.status='ENABLED' AND ad_group_ad.ad.type='RESPONSIVE_SEARCH_AD'");
out.campAssets=await q("SELECT campaign.name, campaign_asset.resource_name, campaign_asset.field_type, campaign_asset.status, asset.name, asset.text_asset.text, asset.promotion_asset.promotion_target, asset.sitelink_asset.link_text FROM campaign_asset WHERE campaign_asset.status='ENABLED' AND campaign.status='ENABLED'");
out.custAssets=await q("SELECT customer_asset.resource_name, customer_asset.field_type, customer_asset.status, asset.text_asset.text, asset.promotion_asset.promotion_target, asset.sitelink_asset.link_text FROM customer_asset WHERE customer_asset.status='ENABLED'");
out.agaText=await q("SELECT campaign.name, asset_group.name, asset_group_asset.resource_name, asset_group_asset.field_type, asset.text_asset.text FROM asset_group_asset WHERE asset_group.status='ENABLED' AND campaign.status='ENABLED' AND asset_group_asset.status='ENABLED'");
// readback
out.rb=await q("SELECT campaign.name, campaign_budget.amount_micros FROM campaign WHERE campaign.id IN (20870572219,23048708836)");
out.rbAg=await q("SELECT asset_group.name, asset_group.status FROM asset_group WHERE asset_group.status != 'REMOVED'");
process.stdout.write(JSON.stringify(out));
