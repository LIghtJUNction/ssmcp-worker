import { json, now, nonce, readLimited } from "./auth.js";

export class Account {
  constructor(sql, env) {
    this.sql = sql;
    this.env = env;
    sql.exec("CREATE TABLE IF NOT EXISTS relay_profile (owner TEXT PRIMARY KEY, username TEXT, announcement TEXT)");
    sql.exec("CREATE TABLE IF NOT EXISTS relay_sessions (id TEXT PRIMARY KEY, owner TEXT, expires INTEGER, mobile INTEGER)");
  }

  get profile() {
    const p = this.sql.exec("SELECT username,announcement FROM relay_profile WHERE owner=?", this.env.GITHUB_OWNER_ID).toArray()[0];
    return { account: p?.username || this.env.SSMCP_USER, announcement: p?.announcement || "" };
  }
  get policy() {
    const limit = (v,d) => Number.isInteger(Number(v)) && Number(v)>=3 && Number(v)<=32 ? Number(v) : d;
    const min=limit(this.env.SSMCP_USERNAME_MIN,3), max=limit(this.env.SSMCP_USERNAME_MAX,32);
    return { min, max, enabled: this.env.SSMCP_RENAME !== "disabled" && min<=max,
      description: "仅使用英文字母、数字、下划线或连字符。以字母开头，以字母或数字结尾。" };
  }
  accepts(name) {
    return name === this.env.SSMCP_USER || name === this.profile.account;
  }
  active(id) {
    return !id || this.sql.exec("SELECT 1 FROM relay_sessions WHERE id=? AND owner=? AND expires>?",
      id,this.env.GITHUB_OWNER_ID,now()).toArray().length===1;
  }
  session(grant, expires) {
    this.sql.exec("DELETE FROM relay_sessions WHERE expires<=?",now());
    if (grant.sid) {
      if(!this.active(grant.sid))return null;
      this.sql.exec("UPDATE relay_sessions SET expires=? WHERE id=?",expires,grant.sid);
      return grant.sid;
    }
    const id=nonce();
    this.sql.exec("INSERT INTO relay_sessions VALUES(?,?,?,?)", id, this.env.GITHUB_OWNER_ID, expires, grant.audience?1:0);
    return id;
  }
  async handle(request, grant, peers) {
    const fail=(error,status=400)=>json({error},status);
    if(!grant.account || !grant.sid || !this.active(grant.sid))return fail("account_consent_required",403);
    const owner=this.env.GITHUB_OWNER_ID;
    const policy=this.policy;
    if(request.method==="GET") {
      const devices = Array.from(new Set((await peers()).map(p=>p.name))).sort().map(name=>({ name,id:name,online:true }));
      const sessions = this.sql.exec("SELECT id,expires,mobile FROM relay_sessions WHERE owner=? AND expires>? ORDER BY expires DESC LIMIT 200",owner,now())
        .toArray().map(row=>({id:row.id,expires_at:row.expires,current:row.id===grant.sid,can_revoke:row.id!==grant.sid,
          name:(row.mobile?"Android":"MCP")+" · "+row.id.slice(0,6)}));
      return json({ ...this.profile, username_policy:policy, can_rename:policy.enabled, admin:true, can_announce:true,
        billing_mode:"free", devices, sessions, users:[{ id:owner,name:this.profile.account,admin:true }] });
    }
    if(request.method!=="POST"||request.headers.get("Content-Type")?.split(";")[0].trim()!=="application/json")return fail("invalid_request",415);
    const raw=await readLimited(request,8192);
    if(!raw)return fail("invalid_request",413);
    let d;
    try{d=JSON.parse(new TextDecoder().decode(raw));}catch{return fail("invalid_request");}
    if(!this.active(grant.sid)||grant.exp<=now())return fail("invalid_token",401);
    switch(d?.action) {
      case "announcement":
        if(typeof d.text!=="string" || d.text.length>2000 || d.text.includes("\0"))return fail("invalid_text");
        this.sql.exec("INSERT INTO relay_profile(owner,announcement) VALUES(?,?) ON CONFLICT(owner) DO UPDATE SET announcement=excluded.announcement",owner,d.text.trim());
        break;
      case "rename": {
        if(!policy.enabled)return fail("disabled",403);
        const name=d.username;
        if(typeof name!=="string" || name.length<policy.min || name.length>policy.max ||
          !/^[A-Za-z][A-Za-z0-9_-]+[A-Za-z0-9]$/.test(name) ||
          /^(?:admin|root|default|system|guest|api|oauth|ssmcp|mcp|login|server|settings|users)$/i.test(name))return fail("invalid_username");
        this.sql.exec("INSERT INTO relay_profile(owner,username) VALUES(?,?) ON CONFLICT(owner) DO UPDATE SET username=excluded.username",owner,name);
        break;
      }
      case "revoke":
        if(typeof d.id!=="string"||d.id===grant.sid)return fail("invalid_session");
        if(!this.sql.exec("DELETE FROM relay_sessions WHERE owner=? AND id=? RETURNING id",owner,d.id).toArray().length)return fail("not_found",404);
        break;
      default:return fail("unsupported_action",403);
    }
    return json({ok:true});
  }
}
